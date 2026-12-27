import { readCoreThread as observeCoreThread } from "./support/core-observation.mjs";
import { installHostTransportBarrier } from "./support/host-transport-barrier.mjs";
import { makeTempDir } from "./support/temp.mjs";
import { desktopBridge, until as untilValue } from "./support/desktop-fixture.mjs";
import {
  launchWebWorkbenchBrowser,
  submitProjectPath,
  verifyDesktopSchedule,
} from "./support/journey-fixture.mjs";
import {
  assertApplicationStopped,
  cleanupSyntheticHostKeychain,
  readFixtureHost,
  stopFixtureHost,
} from "./application-cleanup.mjs";
import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { buildIsolatedHost } from "./remote-native-host-fixture.mjs";
import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  captureSmokeFailure,
  createProjectConversation,
  openSideChat,
  resizeConversation,
  selectConversation,
} from "./smoke-navigation.mjs";

// 模型可用性来自真实 Core；无 Electron 网页工作台 + 真实 Host/Core，仅上游推理使用本地确定性服务。
const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = await makeTempDir("ams-");
const workspace = join(scratch, "workspace"),
  userHome = join(scratch, "user");
await mkdir(workspace);
await mkdir(userHome);
const registry = join(scratch, "registry");
await mkdir(registry, { mode: 0o700 });
execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "ignore" });
const requests = [];
const modelRequests = [];
const wireTiers = [];
const probeRequests = [];
let releaseHeldReply;
const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url.endsWith("/models")) {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: [] }));
    return;
  }
  let body = "";
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body);
  if (payload.messages?.length === 1 && payload.messages[0].content === "Reply with OK.") {
    const probe = { terminalSent: true, closed: false };
    probeRequests.push(probe);
    response.on("close", () => {
      probe.closed = true;
    });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    );
    return;
  }
  const naming = payload.messages?.some(
    (message) =>
      message.role === "system" &&
      JSON.stringify(message.content).includes("Generate a concise semantic session title"),
  );
  if (!naming) {
    requests.push({
      model: payload.model,
      authenticated: request.headers.authorization === "Bearer fixture-key",
      authorizationPresent: request.headers.authorization !== undefined,
    });
    modelRequests.push({
      model: payload.model,
      effort: payload.reasoning_effort ?? null,
      hasEffort: Object.hasOwn(payload, "reasoning_effort"),
    });
    wireTiers.push({
      value: payload.service_tier ?? null,
      present: Object.hasOwn(payload, "service_tier"),
    });
    const lastMessage = JSON.stringify(payload.messages?.at(-1));
    if (lastMessage?.includes("LAST_MODEL_ACCEPTED_FAILURE")) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Deterministic failure after admission" } }));
      return;
    }
    if (lastMessage?.includes("FAST_UNSUPPORTED_TIER")) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unsupported service tier" } }));
      return;
    }
    if (lastMessage?.includes("LAST_MODEL_HOLD_REPLY"))
      await new Promise((resolve) => {
        releaseHeldReply = resolve;
      });
  }
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.end(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "MODEL_SELECTION_OK" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  );
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const config = join(registry, "config.toml");
const composerPicker = process.argv.includes("--composer-picker");
const pickerEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const composerFast = process.argv.includes("--composer-fast");
const sendContinuity = process.argv.includes("--send-continuity");
const coreOnly = process.argv.includes("--core-only");
const defaultsOnly = process.argv.includes("--defaults-only");
const capabilitiesOnly = process.argv.includes("--capabilities-only");
await writeFile(
  config,
  `schema_version=1\n[model]\ncatalog_version=1\nprovider="theta"\nname="theta-model"\n` +
    ["theta", "arena"]
      .map(
        (id) =>
          `\n[model.providers.${id}]\nname="${id}"\nendpoint="http://127.0.0.1:${server.address().port}/v1/chat/completions"\nprotocol="chat-completions"\napi_key_env="AREAL_CREDENTIAL_MISSING_${id}"\nmodels=[{id="${id}-model",enabled=true${id === "theta" ? ",parameters={temperature=0.3}" : ""}}]\n`,
      )
      .join(""),
);
await writeFile(
  config,
  (await readFile(config, "utf8")) +
    `\n[model.providers.env]\nname="env"\nenabled=false\nendpoint="http://127.0.0.1:${server.address().port}/v1/chat/completions"\nprotocol="chat-completions"\napi_key_env="AREAL_MODEL_FIXTURE_KEY"\nmodels=[{id="env-model",enabled=true}]\n`,
);
if (defaultsOnly || capabilitiesOnly) {
  await writeFile(config, "schema_version=1\n[model]\ncatalog_version=1\n");
} else if (composerPicker || composerFast || sendContinuity) {
  await writeFile(
    config,
    `schema_version=1\n[model]\ncatalog_version=1\nprovider="alpha"\nname="alpha-model"\n` +
      ["alpha", "beta"]
        .map(
          (id) =>
            `\n[model.providers.${id}]\nname="${composerPicker ? `Configured ${id}` : id}"\nendpoint="http://127.0.0.1:${server.address().port}/v1/chat/completions"\nprotocol="chat-completions"\nmodels=[{id="${id}-model",enabled=true${composerFast && id === "alpha" ? ',parameters={service_tier="fast"}' : ""},capabilities={tools=true,vision=true,reasoning=true,reasoning_effort_options=${JSON.stringify(composerPicker ? pickerEfforts : ["low", "high"])}}}]\n`,
        )
        .join(""),
  );
}
const env = {
  ...process.env,
  AREAL_GUI_USER_DATA: join(scratch, "electron"),
  AREAL_CORE_HOME: join(scratch, "core"),
  AREAL_CORE_USER_HOME: userHome,
  AREAL_HARNESS_SERVICE_HOME: registry,
  AREAL_CORE_CONFIG_HOME: registry,
  AREAL_CORE_BIN: process.env.AREAL_CORE_BIN || resolve(gui, "../../target/debug/areal"),
};
for (const key of [
  "AREAL_CORE_WORKSPACE",
  "AREAL_CORE_CONFIG",
  "AREAL_HARNESS_HOME",
  "AREAL_HARNESS_CONFIG",
  "AREAL_CORE_DESKTOP_CONFIG",
  "AREAL_CREDENTIAL_MISSING_theta",
  "AREAL_CREDENTIAL_MISSING_arena",
])
  delete env[key];
for (const key of Object.keys(env))
  if (key.startsWith("AREAL_HARNESS_") && key !== "AREAL_HARNESS_SERVICE_HOME") delete env[key];
// 夹具配置显式传入，避免开发版隔离配置根使该目录被忽略。
env.AREAL_HARNESS_HOME = registry;
env.AREAL_CORE_CONFIG = config;
const noProxy = [env.NO_PROXY, env.no_proxy, "127.0.0.1", "localhost"].filter(Boolean).join(",");
env.NO_PROXY = noProxy;
env.no_proxy = noProxy;
// 非法凭据也不能被 Core 启动时的引用注入误标为可用。
env.AREAL_CREDENTIAL_MISSING_arena = "   ";
env.AREAL_MODEL_FIXTURE_KEY = "fixture-key";
if (process.env.AREAL_GUI_EXECUTABLE) {
  delete env.AREAL_CORE_BIN;
  // 发布版 Host 不回退到源码目录，网页入口必须使用同一签名包的资源。
  env.AREAL_WEB_UI_ROOT = join(process.env.AREAL_GUI_EXECUTABLE, "../../Resources/areal-gui");
}
const coreBinary = process.env.AREAL_GUI_EXECUTABLE
  ? join(process.env.AREAL_GUI_EXECUTABLE, "../../Resources/areal-core/bin/areal")
  : env.AREAL_CORE_BIN;
const coreSha256 = createHash("sha256")
  .update(await readFile(coreBinary))
  .digest("hex");
let webSession,
  page,
  stoppingHost,
  persistedLocalStorage = {},
  failure = null,
  passed = false;
const checks = [],
  errors = [];
const stoppedServices = [];
const started = performance.now();
const timings = [];
let phase = "setup";
function markPhase(next) {
  phase = next;
  console.log(
    `[model-selection] phase=${next} elapsedMs=${Math.round(performance.now() - started)} lastCheck=${checks.at(-1) ?? "none"}`,
  );
}
async function timed(label, operation) {
  const start = performance.now();
  try {
    return await operation();
  } finally {
    const elapsedMs = Math.round(performance.now() - start);
    timings.push({ label, elapsedMs });
    console.log(`[model-selection] ${label} elapsedMs=${elapsedMs}`);
  }
}
process.on("exit", (code) => {
  console.log(
    `[model-selection] process exit code=${code} phase=${phase} elapsedMs=${Math.round(performance.now() - started)} lastCheck=${checks.at(-1) ?? "none"}`,
  );
});
function recordCheck(description) {
  checks.push(description);
  console.log(`[model-selection] completed: ${description}`);
}
const button = (name) => page.getByRole("button", { name, exact: true });
async function openModelSettings() {
  await page.keyboard.press("Escape");
  await button("设置").click();
  await button("模型设置").click();
  await page.getByRole("heading", { name: "模型设置", exact: true }).waitFor();
}
async function captureModelThemes(name, menu = false) {
  for (const theme of ["dark", "light"]) {
    if (menu) await openModelSettings();
    await button("外观").click();
    await page
      .getByRole("radio", { name: theme === "dark" ? "深色" : "浅色", exact: true })
      .click();
    await page.waitForFunction(
      (theme) =>
        document.documentElement.classList.contains(`theme-areal-${theme}`) &&
        document.documentElement.classList.contains("dark") === (theme === "dark"),
      theme,
    );
    if (menu) {
      await button("返回应用").click();
      await button(/^选择思考强度/).click();
      await assertComposerActions();
      await assertCompactEffort();
      await page.waitForFunction(() => {
        const menu = document.querySelector('[role="dialog"][aria-label="选择思考强度"]');
        return menu && getComputedStyle(menu).opacity === "1";
      });
      await page.screenshot({
        path: join(scratch, `${name}-effort-${theme}.png`),
        animations: "disabled",
      });
      const slider = page.getByRole("slider", { name: "选择思考强度", exact: true });
      const selected = await slider.getAttribute("aria-valuetext");
      const { control, thumb } = await sliderGeometry(slider);
      await control.hover({ position: { x: thumb.width / 2, y: thumb.height / 2 } });
      await page.getByRole("tooltip").filter({ hasText: /^低$/ }).waitFor();
      await page.waitForFunction(() => {
        const tooltip = document.querySelector('[role="tooltip"]');
        return tooltip && getComputedStyle(tooltip).opacity === "1";
      });
      assert.equal(
        await page.locator(".composer-effort-center strong").innerText(),
        selected,
        "hover feedback never changes the selected strength",
      );
      await page.screenshot({
        path: join(scratch, `${name}-hover-${theme}.png`),
        animations: "disabled",
      });
      await page.mouse.move(0, 0);
      await slider.focus();
      await page.getByRole("tooltip").filter({ hasText: selected }).waitFor();
      await page.waitForFunction(() => {
        const tooltip = document.querySelector('[role="tooltip"]');
        return tooltip && getComputedStyle(tooltip).opacity === "1";
      });
      await page.screenshot({
        path: join(scratch, `${name}-focus-${theme}.png`),
        animations: "disabled",
      });
      await page.keyboard.press("Escape");
      await button(/^选择模型/).click();
      await assertComposerActions();
      await page.screenshot({
        path: join(scratch, `${name}-models-${theme}.png`),
        animations: "disabled",
      });
      await page.keyboard.press("Escape");
    } else {
      await button("模型设置").click();
      await page.locator(".provider-catalog button").filter({ hasText: "theta" }).click();
      const status = page.getByRole("status", { name: "供应商状态", exact: true });
      await status.waitFor();
      assert.match(await status.innerText(), /缺少凭据/);
      assert.deepEqual(
        (await page.locator(".provider-catalog-label").allTextContents()).map((label) =>
          label.trim(),
        ),
        ["已启用", "未启用"],
      );
      await page.screenshot({
        path: join(scratch, `${name}-${theme}.png`),
        animations: "disabled",
      });
    }
  }
}
async function assertComposerActions() {
  assert.equal(await button("使用模型默认").count(), 0);
  assert.equal(await button("配置模型").count(), 0);
}
async function assertEmptyModelIndicator() {
  const indicator = page.getByText("暂无可用模型", { exact: true });
  await indicator.waitFor();
  assert.match(
    await indicator.getAttribute("aria-label"),
    /暂无可用模型，请前往设置 (?:\u2192|>) 模型设置/,
  );
  const bounds = await indicator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const toolbar =
      element.closest(".composer-toolbar")?.getBoundingClientRect() ??
      element.parentElement.getBoundingClientRect();
    const style = getComputedStyle(element);
    const text = document.createRange();
    text.selectNodeContents(element);
    return {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      textHeight: text.getBoundingClientRect().height,
      lineHeight: parseFloat(style.lineHeight),
      toolbarTop: toolbar.top,
      toolbarBottom: toolbar.bottom,
    };
  });
  assert.ok(
    bounds.textHeight <= bounds.lineHeight + 1,
    "the empty model indicator stays on one line",
  );
  assert.ok(
    bounds.top >= bounds.toolbarTop - 1 && bounds.bottom <= bounds.toolbarBottom + 1,
    "empty model text stays within the composer toolbar",
  );
  assert.ok(
    bounds.left >= 0 && bounds.right <= (await page.evaluate(() => innerWidth)),
    "empty model text stays inside the window",
  );
}
async function assertCompactEffort() {
  const menu = page.getByRole("dialog", { name: "选择思考强度", exact: true });
  await menu.getByRole("button", { name: "服务默认", exact: true }).focus();
  await page.waitForFunction(() => document.querySelectorAll('[role="tooltip"]').length === 0);
  assert.equal(
    await menu
      .getByRole("button", { name: /^(无|最少|低|中|高|极高|最高)$/ })
      .filter({ hasText: /./ })
      .count(),
    0,
    "strength choices have no permanently visible text row",
  );
  assert.equal(
    await page.getByRole("tooltip").count(),
    0,
    "strength feedback stays hidden before interaction",
  );
}
async function sliderGeometry(slider) {
  const control = page.locator('[data-slot="slider-control"]').filter({ has: slider });
  const [track, thumb] = await Promise.all([control.boundingBox(), slider.boundingBox()]);
  assert.ok(track && thumb && track.width > thumb.width && thumb.width >= 24 && thumb.height >= 24);
  return { control, track, thumb };
}
async function chooseEffort(name, key) {
  const slider = page.getByRole("slider", { name: "选择思考强度", exact: true });
  const hasSlider = await slider.count();
  if (hasSlider) {
    await slider.evaluate((input) => {
      const editor = document.querySelector('[data-testid="chat-input"]');
      const violations = [];
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          if (record.target === input && record.attributeName === "disabled")
            violations.push("slider disabled");
          if (record.target === editor && record.attributeName === "contenteditable")
            violations.push("editor editability changed");
        }
      });
      observer.observe(document.body, {
        attributes: true,
        subtree: true,
        attributeFilter: ["disabled", "contenteditable"],
      });
      window.effortContinuity = { observer, violations, input };
    });
    await slider.press(key);
  } else {
    const choice = page
      .getByRole("group", { name: "选择思考强度", exact: true })
      .getByRole("button", { name, exact: true });
    await choice.focus();
    assert.equal(
      await choice.evaluate((element) => element === document.activeElement),
      true,
      "the first unselected strength is keyboard reachable",
    );
    await choice.press("Enter");
  }
  await waitForSavedEffort(name);
  assert.equal(
    await page.locator(".composer-effort-center strong").innerText(),
    name,
    "top label follows the saved selection",
  );
  if (hasSlider) {
    const continuity = await page.evaluate(() => {
      const { observer, violations, input } = window.effortContinuity;
      observer.disconnect();
      delete window.effortContinuity;
      return { violations, focused: document.activeElement === input };
    });
    assert.deepEqual(
      continuity.violations,
      [],
      "saving effort never disables the editor or blurs the slider",
    );
    assert.equal(continuity.focused, true, "keyboard effort changes retain slider focus");
  }
}
async function waitForSavedEffort(name) {
  // The range previews pointerIndex while Core saves; the label reflects confirmed configuration.
  const slider = page.getByRole("slider", { name: "选择思考强度", exact: true });
  await page.waitForFunction(
    ({ input, name }) =>
      input.isConnected &&
      input.getAttribute("aria-valuetext") === name &&
      document.querySelector(".composer-effort-center strong")?.textContent === name &&
      !document.querySelector('[data-testid="composer-model-trigger"]')?.hasAttribute("aria-busy"),
    { input: await slider.elementHandle(), name },
  );
}
async function saveProvider() {
  await button("保存").click();
  await button("返回应用").click({ trial: true, timeout: 180_000 });
  assert.equal(
    await button("保存").isDisabled(),
    true,
    "One Save persists the draft without a busy retry",
  );
  await until(
    async () => (await call("providers", { operation: "list" })).pendingApply === false,
    "saved configuration is applied",
  );
  assert.equal(await button("应用模型配置").count(), 0);
}

const bridge = desktopBridge(() => page);
const { state, call } = bridge;
const until = (predicate, label) => bridge.untilState(predicate, label, { interval: 80 });
async function waitForServiceIdle({ canStop = false } = {}) {
  try {
    await untilValue(
      async () => {
        const snapshot = await state();
        const hostStatus = await webSession.host.gatewayRead("host.status", {});
        const projects = snapshot.projects ?? [];
        const activePending = projects.some((project) => (project.pending?.length ?? 0) > 0);
        const activeTurns = projects.some((project) =>
          Object.values(project.state?.threads ?? {}).some((thread) =>
            (thread.turns ?? []).some((turn) => turn.status === "inProgress"),
          ),
        );
        const starting = (hostStatus.projects ?? []).some(
          (project) => project.state === "starting" || project.state === "stopping",
        );
        const ready = snapshot.connection?.state === "ready" && hostStatus.state === "running";
        return {
          ok: ready,
          connectionState: snapshot.connection?.state ?? null,
          hostState: hostStatus.state ?? null,
          busy: activePending || activeTurns,
          starting,
          canStop: ready && !activePending && !activeTurns && !starting,
        };
      },
      canStop ? "service can stop" : "service operations settled",
      {
        accept: (status) =>
          status.ok && (canStop ? status.canStop : !status.busy && !status.starting),
      },
    );
  } catch (error) {
    try {
      await captureSmokeFailure(page, scratch, error);
    } catch (observationError) {
      console.error("[model-selection] failed to capture service idle state:", observationError);
    }
    throw error;
  }
}
async function openProjectDialog() {
  await button("打开项目").click();
  const choice = page.getByRole("menuitem").first();
  if (await choice.isVisible().catch(() => false)) await choice.click();
  return page.getByRole("dialog", { name: "打开项目" });
}
async function openProjectPath(path) {
  await openProjectDialog();
  await submitProjectPath(page, path);
}
async function cancelOpenProject() {
  const dialog = await openProjectDialog();
  await dialog.getByRole("button", { name: "取消" }).click();
}
const fixtureProject = (snapshot) =>
  snapshot.projects.find((project) => project.root === workspace);
async function showModel(name) {
  const model = fixtureProject(await state()).models.find(
    (item) => item.providerId && (item.displayName === name || item.modelId === name),
  );
  assert.ok(model, `catalog contains ${name}`);
  const provider = model.providerName || model.providerId || "服务默认";
  await page.getByRole("tab", { name: provider, exact: true }).click();
  return page.getByRole("radio", { name, exact: true });
}
// macOS 源码测试默认使用文件凭据库，签名包始终验证系统钥匙串。
const useFileVault =
  process.platform === "darwin" &&
  !process.env.AREAL_GUI_EXECUTABLE &&
  process.env.AREAL_TEST_HOST_KEYCHAIN !== "1";
let testHostBinary;
let testHost;
async function startFixtureHost() {
  const home = env.AREAL_HARNESS_SERVICE_HOME;
  const { hostEnvironment } = createRequire(new URL("../app/package.json", import.meta.url))(
    "@areal/client/node",
  );
  await mkdir(home, { recursive: true, mode: 0o700 });
  testHostBinary ??= useFileVault ? await buildIsolatedHost() : coreBinary;
  testHost = spawn(
    testHostBinary,
    useFileVault
      ? ["--exact", "server::tests::isolated_remote_host", "--ignored", "--nocapture"]
      : ["host", "run"],
    {
      env: {
        ...hostEnvironment(home, env),
        // Security.framework 通过登录 HOME 查找默认钥匙串。工具用户目录仍由 AREAL_CORE_USER_HOME 隔离。
        ...(process.platform === "darwin" && !useFileVault ? {} : { HOME: userHome }),
        TMPDIR: scratch,
        AREAL_WEB_UI_ROOT: env.AREAL_WEB_UI_ROOT,
        AREAL_CORE_BIN: coreBinary,
      },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  stoppingHost = await untilValue(async () => {
    assert.equal(testHost.exitCode ?? testHost.signalCode, null, "isolated Host must be running");
    const current = await readFixtureHost(env);
    return current?.pid === testHost.pid && current;
  }, "isolated Host publication");
}

async function cleanupFileVault() {
  const vault = join(env.AREAL_HARNESS_SERVICE_HOME, "host", "vault");
  for (const name of await readdir(vault).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })) {
    const path = join(vault, name);
    const stat = await lstat(path);
    assert.ok(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600);
    await unlink(path);
    await assert.rejects(lstat(path), { code: "ENOENT" });
  }
}

async function stopServiceImpl() {
  console.log("[model-selection] stopping isolated Host");
  if (!stoppingHost) return;
  const receipt = await stopFixtureHost(coreBinary, env.AREAL_HARNESS_SERVICE_HOME, scratch);
  assert.equal(receipt?.state, "completed", "original fixture Host stop remains UNKNOWN");
  await assertApplicationStopped(coreBinary, env, { hostPid: stoppingHost.pid });
  if (testHost) {
    assert.equal(testHost.pid, stoppingHost.pid);
    await untilValue(
      () => testHost.exitCode !== null || testHost.signalCode !== null,
      "isolated Host exit",
    );
    assert.equal(testHost.exitCode, 0);
    testHost = undefined;
  }
  stoppedServices.push({ pid: stoppingHost.pid, exited: true });
  stoppingHost = undefined;
}
async function readCoreThread(threadId) {
  return observeCoreThread({
    binary: coreBinary,
    env,
    gui,
    threadId,
    project: fixtureProject(await state()),
    workspace,
  });
}
async function waitForCoreTurn(threadId, { text, status = "completed", count, label = text }) {
  let turn;
  await until(async () => {
    const thread = await readCoreThread(threadId);
    turn = thread.turns.at(-1);
    return (
      (count === undefined || thread.turns.length === count) &&
      turn?.status === status &&
      turn.items.some(
        (item) => item.type === "userMessage" && JSON.stringify(item.content).includes(text),
      )
    );
  }, label);
  return turn;
}
async function launchImpl() {
  console.log("[model-selection] launching Web workbench");
  const savedStorage = { ...persistedLocalStorage };
  const useLargeFont = composerPicker || composerFast;
  if (useFileVault || process.env.AREAL_GUI_EXECUTABLE) await startFixtureHost();
  webSession = await launchWebWorkbenchBrowser({
    binary: coreBinary,
    env,
    viewport: { width: 1440, height: 960 },
    setupPage: async (target, context) => {
      target.on("pageerror", (error) => errors.push(error.message));
      // 本专项统计执行请求；提示预测由独立专项验收，避免辅助请求混入不重放断言。
      await context.addInitScript(
        ({ saved, largeFont }) => {
          if (sessionStorage.getItem("__areal_smoke_storage_seeded") !== "1") {
            for (const [key, value] of Object.entries(saved)) {
              localStorage.setItem(key, value);
            }
            const prefKey = "areal-gui:application-preferences";
            const preferences = JSON.parse(localStorage.getItem(prefKey) ?? "{}");
            localStorage.setItem(
              prefKey,
              JSON.stringify({ ...preferences, nextPromptSuggestions: false }),
            );
            if (largeFont) localStorage.setItem("areal-gui:font-size", "18");
            sessionStorage.setItem("__areal_smoke_storage_seeded", "1");
          }
        },
        { saved: savedStorage, largeFont: useLargeFont },
      );
    },
  });
  if (testHost) assert.equal((await readFixtureHost(env))?.pid, testHost.pid);
  page = webSession.page;
  page.setDefaultTimeout(15000);
  await until((s) => s.connection?.state === "ready", "web workbench ready");
}
async function closeGuiImpl() {
  console.log("[model-selection] closing Web workbench");
  const current = webSession;
  if (!current) return;
  stoppingHost = await readFixtureHost(env);
  try {
    if (!failure) {
      // 模型回合完成后仍可能结算后台读取与配置更新；确认可空闲停止后再关闭浏览器与会话。
      await waitForServiceIdle({ canStop: true });
      persistedLocalStorage = await page
        .evaluate(() => Object.fromEntries(Object.entries(localStorage)))
        .catch(() => persistedLocalStorage);
    }
  } catch (error) {
    await captureSmokeFailure(page, scratch, error);
    throw error;
  } finally {
    await current.close();
    webSession = undefined;
    page = undefined;
  }
}
const launch = () => timed("GUI launch", launchImpl);
const closeGui = () => timed("GUI close", closeGuiImpl);
const stopService = () => timed("Host stop and Core cleanup", stopServiceImpl);
async function verifyModelCapabilities() {
  console.log("[model-selection] verifying model capabilities");
  const previous = await call("providers", { operation: "list" });
  await waitForServiceIdle();
  const seeded = await call("providers", {
    operation: "saveAndApply",
    expectedRevision: previous.revision,
    authentication: "none",
    provider: {
      name: "Capabilities",
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      protocol: "chatCompletions",
      enabled: true,
      parameters: {},
      models: [{ id: "legacy-capabilities", enabled: true, parameters: {} }],
    },
  });
  const provider = seeded.data.find((item) => item.name === "Capabilities");
  await button("刷新供应商").click();
  await page.locator(".provider-catalog button").filter({ hasText: "Capabilities" }).click();
  await button("添加模型").click();
  let editor = page.getByRole("dialog", { name: "添加模型", exact: true });
  await editor.waitFor();
  assert.equal(
    await editor
      .getByRole("switch", { name: "工具调用", exact: true })
      .getAttribute("aria-checked"),
    "true",
  );
  assert.equal(
    await editor
      .getByRole("switch", { name: "视觉输入", exact: true })
      .getAttribute("aria-checked"),
    "false",
  );
  assert.equal(
    await editor
      .getByRole("switch", { name: "推理能力", exact: true })
      .getAttribute("aria-checked"),
    "true",
  );
  assert.equal(await editor.getByRole("spinbutton", { name: "模型温度", exact: true }).count(), 0);
  for (const name of ["无", "低", "中", "高", "极高"]) {
    const option = editor.getByRole("checkbox", { name, exact: true });
    assert.equal(
      await option.isChecked(),
      true,
      "new custom models pre-select default reasoning strengths",
    );
  }
  await editor.getByRole("checkbox", { name: "无", exact: true }).uncheck();
  for (const name of ["最少", "最高"])
    assert.equal(await editor.getByRole("checkbox", { name, exact: true }).isChecked(), false);
  const fields = {
    id: editor.getByRole("textbox", { name: "模型 ID", exact: true }),
    name: editor.getByRole("textbox", { name: "显示名称", exact: true }),
    context: editor.getByRole("spinbutton", { name: "模型上下文 Token", exact: true }),
    output: editor.getByRole("spinbutton", { name: "模型最大输出 Token", exact: true }),
  };
  await fields.id.fill("capability-model");
  await fields.name.fill("Capability model");
  await fields.context.fill("500000");
  await fields.output.fill("12000");
  const boxes = Object.fromEntries(
    await Promise.all(
      Object.entries(fields).map(async ([key, locator]) => [key, await locator.boundingBox()]),
    ),
  );
  assert.ok(
    Math.abs(boxes.id.y - boxes.name.y) <= 2 && boxes.id.x + boxes.id.width <= boxes.name.x,
    "model ID and name share a two-column row",
  );
  assert.ok(
    Math.abs(boxes.context.y - boxes.output.y) <= 2 &&
      boxes.context.x + boxes.context.width <= boxes.output.x,
    "context and output budgets share a two-column row",
  );
  await page.screenshot({
    path: join(scratch, "custom-model-defaults.png"),
    animations: "disabled",
  });
  await editor.getByRole("button", { name: "保存模型", exact: true }).click();
  await saveProvider();
  const configuredModel = async () =>
    (await call("providers", { operation: "list" })).data
      .find((item) => item.id === provider.id)
      .models.find((item) => item.id === "capability-model");
  const saved = await configuredModel();
  assert.deepEqual(saved.capabilities, {
    tools: true,
    vision: false,
    reasoning: true,
    reasoningEffortOptions: ["low", "medium", "high", "xhigh"],
  });
  assert.equal(saved.parameters.contextWindowTokens, 500000);
  assert.equal(saved.parameters.maxOutputTokens, 12000);
  await until(
    (snapshot) =>
      fixtureProject(snapshot)?.models.some((model) => model.modelId === "capability-model"),
    "custom capabilities reach Core catalog",
  );
  const catalogModel = (snapshot) =>
    fixtureProject(snapshot).models.find((model) => model.modelId === "capability-model");
  assert.deepEqual(catalogModel(await state()).reasoningEffortOptions, [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  await button("返回应用").click();
  await createProjectConversation(page, "workspace");
  await button(/^选择模型/).click();
  await (await showModel("Capability model")).click();
  await page.keyboard.press("Escape");
  await button(/^选择思考强度/).click();
  assert.equal(
    await page.getByRole("slider", { name: "选择思考强度", exact: true }).count(),
    0,
    "a newly selected custom model keeps effort unspecified until explicit selection",
  );
  assert.deepEqual(
    await page
      .getByRole("group", { name: "选择思考强度", exact: true })
      .getByRole("button")
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label"))),
    ["低", "中", "高", "极高"],
    "the custom model offers exactly its configured strengths",
  );
  await page.getByRole("button", { name: "中", exact: true }).click();
  await page.keyboard.press("Escape");
  await captureModelThemes("composer-selection", true);
  const send = async (text, expected) => {
    const before = modelRequests.length;
    const currentId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
    const beforeTurns = currentId ? (await readCoreThread(currentId)).turns.length : 0;
    await page.getByTestId("chat-input").fill(text);
    await button("发送").click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="areal-workbench"]')?.dataset.threadId,
    );
    const threadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
    if (currentId) assert.equal(threadId, currentId, "send remains bound to the original thread");
    const completedTurn = await waitForCoreTurn(threadId, { text, count: beforeTurns + 1 });
    assert.equal(modelRequests.length, before + 1);
    await page
      .locator(`[data-turn-id="${completedTurn.id}"][data-turn-status="completed"]`)
      .waitFor();
    assert.deepEqual(modelRequests.at(-1), expected);
  };
  await button(/^选择思考强度/).click();
  assert.equal(
    await page.getByRole("slider", { name: "选择思考强度", exact: true }).getAttribute("max"),
    "3",
  );
  await assertComposerActions();
  assert.equal(
    await page
      .getByRole("slider", { name: "选择思考强度", exact: true })
      .getAttribute("aria-valuetext"),
    "中",
  );
  await page.keyboard.press("Escape");
  await send("New reasoning model displays and sends concrete medium", {
    model: "capability-model",
    effort: "medium",
    hasEffort: true,
  });
  await button(/^选择思考强度/).click();
  await chooseEffort("高", "ArrowRight");
  await chooseEffort("极高", "ArrowRight");
  await page.mouse.move(0, 0);
  const dragSlider = page.getByRole("slider", { name: "选择思考强度", exact: true });
  await page.waitForFunction(
    (input) => input.isConnected && input.disabled === false,
    await dragSlider.elementHandle(),
  );
  const { track, thumb } = await sliderGeometry(dragSlider);
  const dragX = (index) => track.x + thumb.width / 2 + ((track.width - thumb.width) * index) / 3;
  const dragY = track.y + track.height / 2;
  await page.mouse.move(dragX(3), dragY);
  await page.mouse.down();
  await page.mouse.move(dragX(0), dragY, { steps: 8 });
  assert.equal(
    await page.locator(".composer-effort-center strong").innerText(),
    "极高",
    "no save while dragging",
  );
  assert.equal(await dragSlider.isEnabled(), true);
  await page.mouse.up();
  await waitForSavedEffort("低");
  await page.waitForFunction(
    (input) => input.isConnected && input.disabled === false,
    await dragSlider.elementHandle(),
  );
  await page.mouse.move(dragX(0), dragY);
  await page.mouse.down();
  await page.mouse.move(dragX(3), dragY, { steps: 8 });
  assert.equal(
    await page.locator(".composer-effort-center strong").innerText(),
    "低",
    "no save while dragging",
  );
  assert.equal(await dragSlider.isEnabled(), true);
  await page.mouse.up();
  await waitForSavedEffort("极高");
  await page.keyboard.press("Escape");
  await send("Recommended extra-high effort reaches provider", {
    model: "capability-model",
    effort: "xhigh",
    hasEffort: true,
  });
  const editCapabilities = async () => {
    await openModelSettings();
    await page.locator(".provider-catalog button").filter({ hasText: "Capabilities" }).click();
    await button("模型 Capability model 更多操作").click();
    await page.getByRole("menuitem", { name: "编辑模型 capability-model", exact: true }).click();
    editor = page.getByRole("dialog", { name: "编辑模型", exact: true });
    await editor.waitFor();
  };
  const unsupportedHistory = await page
    .getByTestId("areal-workbench")
    .getAttribute("data-thread-id");
  await editCapabilities();
  const effortGroup = editor.getByRole("group", { name: "允许的推理强度", exact: true });
  for (const checkbox of await effortGroup.getByRole("checkbox").all())
    if (await checkbox.isChecked()) await checkbox.click();
  await effortGroup.getByRole("checkbox", { name: "低", exact: true }).click();
  await effortGroup.getByRole("checkbox", { name: "高", exact: true }).click();
  await page.screenshot({
    path: join(scratch, "custom-model-reasoning-options.png"),
    animations: "disabled",
  });
  await editor.getByRole("button", { name: "保存模型", exact: true }).click();
  await saveProvider();
  assert.deepEqual((await configuredModel()).capabilities, {
    tools: true,
    vision: false,
    reasoning: true,
    reasoningEffortOptions: ["low", "high"],
  });
  await until(
    (snapshot) =>
      JSON.stringify(catalogModel(snapshot)?.reasoningEffortOptions) ===
      JSON.stringify(["low", "high"]),
    "configured effort subset reaches Composer catalog",
  );
  await button("返回应用").click();
  await createProjectConversation(page, "workspace");
  assert.match(await button(/^选择思考强度/).innerText(), /低/);
  await send("Unsupported remembered effort falls back to the first supported value", {
    model: "capability-model",
    effort: "low",
    hasEffort: true,
  });
  await selectConversation(page, unsupportedHistory);
  assert.match(await button(/^选择思考强度/).innerText(), /极高/);
  const rejectedDraft = "UNSUPPORTED_HISTORY_DRAFT";
  const beforeRejected = modelRequests.length;
  await page.getByTestId("chat-input").fill(rejectedDraft);
  await button("发送").click();
  await page
    .getByRole("alert")
    .filter({ hasText: /reasoning|强度|推理/i })
    .waitFor();
  assert.match(await page.getByTestId("chat-input").innerText(), /UNSUPPORTED_HISTORY_DRAFT/);
  assert.equal(modelRequests.length, beforeRejected);
  await page.getByTestId("chat-input").fill("");
  await button(/^选择思考强度/).click();
  const slider = page.getByRole("slider", { name: "选择思考强度", exact: true });
  assert.equal(await slider.count(), 0, "an unsupported historical strength has no slider value");
  assert.deepEqual(
    await page
      .getByRole("group", { name: "选择思考强度", exact: true })
      .getByRole("button")
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label"))),
    ["低", "高"],
  );
  await chooseEffort("低");
  await page.keyboard.press("Escape");
  await send("Configured lower effort reaches provider", {
    model: "capability-model",
    effort: "low",
    hasEffort: true,
  });
  await button(/^选择思考强度/).click();
  assert.equal(await slider.getAttribute("max"), "1");
  await chooseEffort("高", "ArrowRight");
  await page.keyboard.press("Escape");
  await send("Configured upper effort reaches provider", {
    model: "capability-model",
    effort: "high",
    hasEffort: true,
  });
  await editCapabilities();
  await editor.getByRole("switch", { name: "推理能力", exact: true }).click();
  await editor.getByRole("button", { name: "保存模型", exact: true }).click();
  await saveProvider();
  assert.deepEqual((await configuredModel()).capabilities, {
    tools: true,
    vision: false,
    reasoning: false,
  });
  await button("返回应用").click();
  await button(/^选择思考强度/).click();
  await button("服务默认").click();
  await page.keyboard.press("Escape");
  await send("Service default omits effort for a model with reasoning disabled", {
    model: "capability-model",
    effort: null,
    hasEffort: false,
  });
  await editCapabilities();
  await editor.getByRole("switch", { name: "推理能力", exact: true }).click();
  for (const checkbox of await effortGroup.getByRole("checkbox").all())
    if (await checkbox.isChecked()) await checkbox.click();
  await editor.getByRole("button", { name: "保存模型", exact: true }).click();
  await saveProvider();
  assert.deepEqual((await configuredModel()).capabilities.reasoningEffortOptions ?? [], []);
  await until(
    (snapshot) =>
      JSON.stringify(catalogModel(snapshot)?.reasoningEffortOptions) === JSON.stringify([]),
    "empty configured subset does not invent supported effort options",
  );
  await button("返回应用").click();
  await button(/^选择思考强度/).click();
  assert.equal(await page.getByRole("slider", { name: "选择思考强度", exact: true }).count(), 0);
  assert.equal(await page.getByRole("group", { name: "选择思考强度", exact: true }).count(), 0);
  await page.screenshot({
    path: join(scratch, "custom-model-effort-empty.png"),
    animations: "disabled",
  });
  await button("服务默认").click();
  await page.waitForFunction(() =>
    document.querySelector('button[aria-label^="选择思考强度"]')?.textContent.includes("服务默认"),
  );
  await page.keyboard.press("Escape");
  await send(
    "Empty effort subset requires explicit service default to omit unsupported parameters",
    {
      model: "capability-model",
      effort: null,
      hasEffort: false,
    },
  );
  await editCapabilities();
  await editor.getByRole("switch", { name: "推理能力", exact: true }).click();
  await editor.getByRole("button", { name: "保存模型", exact: true }).click();
  await saveProvider();
  await button("返回应用").click();
  await button(/^选择思考强度/).click();
  assert.equal(await page.getByRole("slider", { name: "选择思考强度", exact: true }).count(), 0);
  await page.keyboard.press("Escape");
  await send("Service default remains omitted after reasoning is disabled", {
    model: "capability-model",
    effort: null,
    hasEffort: false,
  });
  recordCheck(
    "custom model defaults, paired budget fields, persisted capabilities, historical rejection, configured effort subset, and service default reach Core",
  );
  await openModelSettings();
  await page.locator(".provider-catalog button").filter({ hasText: "Capabilities" }).waitFor();
  await waitForServiceIdle();
  const current = await call("providers", { operation: "list" });
  await call("providers", {
    operation: "removeAndApply",
    id: provider.id,
    expectedRevision: current.revision,
  });
  await button("刷新供应商").click();
}
async function verifyModelDefaults(projectId) {
  console.log("[model-selection] verifying model defaults and recovery");
  const waitForAcceptedProjection = async (threadId, label) => {
    const accepted = (await readCoreThread(threadId)).desktop.lastAcceptedModel;
    await until((snapshot) => {
      const projected = snapshotProject(snapshot)?.lastAcceptedModel;
      return (
        projected?.acceptedAt === accepted.acceptedAt &&
        projected.modelId === accepted.modelId &&
        projected.model?.providerId === accepted.model?.providerId &&
        projected.model?.modelId === accepted.model?.modelId &&
        projected.reasoningEffort === accepted.reasoningEffort
      );
    }, label);
    return accepted;
  };
  await waitForServiceIdle();
  const previous = await call("providers", { operation: "list" });
  const seeded = await call("providers", {
    operation: "saveAndApply",
    expectedRevision: previous.revision,
    authentication: "none",
    provider: {
      name: "Defaults",
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      protocol: "chatCompletions",
      enabled: true,
      parameters: {},
      models: [
        {
          id: "alpha-default",
          displayName: "Alpha",
          enabled: true,
          parameters: { reasoningEffort: "high", temperature: 0.4, maxOutputTokens: 4096 },
        },
        {
          id: "beta-default",
          displayName: "Beta",
          enabled: true,
          parameters: {},
        },
      ].map((model) => ({
        ...model,
        capabilities: {
          tools: true,
          vision: true,
          reasoning: true,
          reasoningEffortOptions: ["none", "minimal", "low", "medium", "high", "xhigh"],
        },
      })),
    },
  });
  const provider = seeded.data.find((item) => item.name === "Defaults");
  assert.ok(provider);
  const snapshotProject = (snapshot) => snapshot.projects.find((item) => item.id === projectId);
  const expectModel = async (name, effort) => {
    await page.waitForFunction(
      ({ name, effort }) => {
        const label = document.querySelector('button[aria-label^="选择模型"]')?.textContent ?? "";
        const strength =
          document.querySelector('button[aria-label^="选择思考强度"]')?.textContent ?? "";
        return label.includes(name) && strength.includes(effort);
      },
      { name, effort },
    );
  };
  const settings = async () => {
    await openModelSettings();
  };
  const setDefault = async (
    name,
    reference = {
      providerId: provider.id,
      modelId: name === "Alpha" ? "alpha-default" : "beta-default",
    },
  ) => {
    const catalog = await call("providers", { operation: "list" });
    await waitForServiceIdle();
    await call("providers", {
      operation: "defaultAndApply",
      expectedRevision: catalog.revision,
      model: reference,
    });
    let configured;
    await until(async () => {
      configured = await call("providers", { operation: "list" });
      return (
        configured.defaultModel?.providerId === reference.providerId &&
        configured.defaultModel?.modelId === reference.modelId &&
        !configured.pendingApply
      );
    }, "fallback default save reaches its authoritative configuration");
    assert.deepEqual(configured.defaultModel, reference);
    assert.equal(configured.pendingApply, false);
  };
  const chooseModel = async (name) => {
    await button(/^选择模型/).click();
    await (await showModel(name)).click();
    await page.keyboard.press("Escape");
  };
  const chooseNone = async () => {
    await button(/^选择思考强度/).click();
    const threadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
    await assertComposerActions();
    await chooseEffort("无", "Home");
    await until(
      (snapshot) =>
        snapshotProject(snapshot)?.configurations?.[threadId]?.parameters?.reasoningEffort ===
        "none",
      "keyboard selects the first explicit none option",
    );
    await page.waitForFunction(
      () => !document.querySelector('button[aria-label^="选择模型"]')?.disabled,
    );
    await page.keyboard.press("Escape");
  };
  const send = async (text, expected) => {
    const before = modelRequests.length;
    const originalThreadId = await page
      .getByTestId("areal-workbench")
      .getAttribute("data-thread-id");
    await page.getByTestId("chat-input").fill(text);
    await button("发送").click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="areal-workbench"]')?.dataset.threadId,
    );
    const threadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
    if (originalThreadId) assert.equal(threadId, originalThreadId);
    const turn = await waitForCoreTurn(threadId, { text });
    await page.locator(`[data-turn-id="${turn.id}"][data-turn-status="completed"]`).waitFor();
    assert.equal(modelRequests.length, before + 1);
    assert.deepEqual(modelRequests.at(-1), expected);
    return threadId;
  };
  await page.getByRole("button", { name: "刷新供应商", exact: true }).click();
  await setDefault("Alpha");
  await page.screenshot({
    path: join(scratch, "default-model-settings.png"),
    animations: "disabled",
  });
  await button("返回应用").click();
  await createProjectConversation(page, "workspace");
  await chooseModel("Alpha");
  await expectModel("Alpha", "高");
  const switched = await send("Default Alpha uses configured high", {
    model: "alpha-default",
    effort: "high",
    hasEffort: true,
  });
  const alphaConfiguration = snapshotProject(await state()).configurations[switched];
  assert.equal(alphaConfiguration.parameters.temperature, 0.4);
  assert.equal(alphaConfiguration.parameters.maxOutputTokens, 4096);
  await chooseModel("Alpha");
  assert.deepEqual(
    snapshotProject(await state()).configurations[switched],
    alphaConfiguration,
    "clicking selected model retains its configuration",
  );
  await chooseModel("Beta");
  await expectModel("Beta", "默认");
  await button(/^选择思考强度/).click();
  await page.getByRole("button", { name: "中", exact: true }).click();
  await page.keyboard.press("Escape");
  await expectModel("Beta", "中");
  const switchedParameters = snapshotProject(await state()).configurations[switched].parameters;
  assert.ok(
    switchedParameters.temperature == null,
    "model switch clears the previous model temperature",
  );
  assert.ok(
    switchedParameters.maxOutputTokens == null,
    "model switch clears the previous model output budget",
  );
  await chooseNone();
  await expectModel("Beta", "无");
  await until(
    (snapshot) =>
      snapshotProject(snapshot)?.configurations?.[switched]?.parameters?.reasoningEffort === "none",
    "unsent model and effort changes persist",
  );
  await createProjectConversation(page, "workspace");
  await expectModel("Alpha", "高");
  const alpha = await send("Unsent Beta selection does not change last accepted Alpha", {
    model: "alpha-default",
    effort: "high",
    hasEffort: true,
  });
  await settings();
  await setDefault("Beta");
  await button("返回应用").click();
  await expectModel("Alpha", "高");
  await createProjectConversation(page, "workspace");
  await expectModel("Alpha", "高");
  await chooseModel("Beta");
  await expectModel("Beta", "默认");
  await button(/^选择思考强度/).click();
  await page.getByRole("button", { name: "中", exact: true }).click();
  await page.keyboard.press("Escape");
  await expectModel("Beta", "中");
  const beta = await send("Explicit draft Beta displays and sends its user-selected medium", {
    model: "beta-default",
    effort: "medium",
    hasEffort: true,
  });
  await chooseNone();
  await expectModel("Beta", "无");
  await send("Explicit none remains distinct", {
    model: "beta-default",
    effort: "none",
    hasEffort: true,
  });
  await createProjectConversation(page, "workspace");
  await expectModel("Beta", "无");
  await send("New conversation inherits accepted explicit none", {
    model: "beta-default",
    effort: "none",
    hasEffort: true,
  });
  await selectConversation(page, beta);
  await expectModel("Beta", "无");
  await call("configure", { projectId, threadId: beta, parameters: { reasoningEffort: null } });
  await expectModel("Beta", "默认");
  const historicalConfig = snapshotProject(await state()).configurations[beta];
  await button(/^选择思考强度/).click();
  await assertComposerActions();
  assert.equal(await page.getByRole("slider", { name: "选择思考强度", exact: true }).count(), 0);
  await page.keyboard.press("Escape");
  assert.deepEqual(
    snapshotProject(await state()).configurations[beta],
    historicalConfig,
    "opening historical unspecified strength does not write configuration",
  );
  await button(/^选择思考强度/).click();
  await chooseEffort("无", "Home");
  await expectModel("Beta", "无");
  await page.keyboard.press("Escape");
  await until(
    (snapshot) =>
      snapshotProject(snapshot)?.configurations?.[beta]?.parameters?.reasoningEffort === "none",
    "keyboard selects explicit none from unspecified history",
  );
  await call("configure", { projectId, threadId: beta, parameters: { reasoningEffort: null } });
  await expectModel("Beta", "默认");
  await send("Historical unspecified effort stays omitted until explicitly selected", {
    model: "beta-default",
    effort: null,
    hasEffort: false,
  });
  const failedRequestId = randomUUID();
  const failedSubmission = {
    projectId,
    threadId: switched,
    requestId: failedRequestId,
    text: "LAST_MODEL_ACCEPTED_FAILURE",
  };
  await call("send", failedSubmission);
  const failedAccepted = await waitForAcceptedProjection(
    switched,
    "admission records selection before model success",
  );
  assert.equal(
    failedAccepted.modelId,
    "beta-default",
    "admission records selection before model success",
  );
  assert.equal(failedAccepted.reasoningEffort, "none");
  await waitForCoreTurn(switched, {
    text: "LAST_MODEL_ACCEPTED_FAILURE",
    status: "failed",
    label: "model failure after admission",
  });
  await createProjectConversation(page, "workspace");
  await expectModel("Beta", "无");
  await call("send", { projectId, threadId: alpha, text: "LAST_MODEL_HOLD_REPLY" });
  await until(() => !!releaseHeldReply, "held model request");
  const heldAccepted = await waitForAcceptedProjection(alpha, "held admission records preference");
  assert.equal(heldAccepted.modelId, "alpha-default");
  const queued = await call("send", {
    projectId,
    threadId: alpha,
    text: "Queued preference admission",
  });
  assert.ok(queued.queued === true || queued.queueItemId, "active main submission is queued");
  const queuedAccepted = await waitForAcceptedProjection(
    alpha,
    "queue admission updates preference",
  );
  assert.ok(
    queuedAccepted.acceptedAt > heldAccepted.acceptedAt,
    "queue admission updates preference without waiting for execution",
  );
  await selectConversation(page, switched);
  await expectModel("Beta", "无");
  await send("Newer Beta admission while Alpha is queued", {
    model: "beta-default",
    effort: "none",
    hasEffort: true,
  });
  const beforeQueueExecution = await waitForAcceptedProjection(
    switched,
    "newer Beta admission reaches the shared projection",
  );
  assert.equal(beforeQueueExecution.model?.providerId, provider.id);
  assert.equal(beforeQueueExecution.modelId, "beta-default");
  assert.equal(beforeQueueExecution.reasoningEffort, "none");
  assert.ok(beforeQueueExecution.acceptedAt > queuedAccepted.acceptedAt);
  releaseHeldReply();
  releaseHeldReply = undefined;
  await waitForCoreTurn(alpha, {
    text: "Queued preference admission",
    label: "queued Alpha executes",
  });
  assert.deepEqual(
    snapshotProject(await state()).lastAcceptedModel,
    beforeQueueExecution,
    "background queue execution cannot replace a newer admission",
  );
  await createProjectConversation(page, "workspace");
  await expectModel("Beta", "无");
  await selectConversation(page, alpha);
  await expectModel("Alpha", "高");
  await send("Historical Alpha ignores changed global default", {
    model: "alpha-default",
    effort: "high",
    hasEffort: true,
  });
  const beforeReceiptReplay = await waitForAcceptedProjection(
      alpha,
      "historical Alpha admission reaches the shared projection",
    ),
    requestsBeforeReplay = modelRequests.length;
  const turnsBeforeReplay = (await readCoreThread(switched)).turns.length;
  // 复用已知提交的 requestId 在 Host 走幂等回执或冲突拒绝，都不会重复执行模型、增加 Turn 或覆盖更新后的偏好。
  let replayError = null;
  const replayResult = await call("send", failedSubmission).catch((error) => {
    replayError = error;
    return null;
  });
  assert.ok(
    replayResult?.threadId === switched ||
      replayError?.code === "COMMAND_CONFLICT" ||
      /conflict|duplicate|already|replay|rejected/i.test(String(replayError?.message ?? "")),
    `unexpected duplicate submission outcome: ${JSON.stringify({ replayResult, replayError: replayError?.message, code: replayError?.code })}`,
  );
  assert.equal(
    (await readCoreThread(switched)).turns.length,
    turnsBeforeReplay,
    "duplicate submission does not create another turn",
  );
  assert.equal(
    modelRequests.length,
    requestsBeforeReplay,
    "duplicate submission does not execute the model again",
  );
  assert.deepEqual(
    snapshotProject(await state()).lastAcceptedModel,
    beforeReceiptReplay,
    "duplicate submission cannot overwrite newer preference",
  );
  recordCheck(
    "main and queued admission update preference before completion; model failure retains it; queued execution and rejected duplicate submission cannot overwrite newer admission",
  );
  await selectConversation(page, switched);
  await expectModel("Beta", "无");
  const beforeRestart = modelRequests.length;
  await writeFile(
    join(scratch, "model-defaults-before.json"),
    JSON.stringify(await state(), null, 2),
  );
  await closeGui();
  await stopService();
  await launch();
  await until((snapshot) => {
    const target = snapshotProject(snapshot);
    return (
      snapshot.connection?.state === "ready" &&
      target &&
      (target.state?.connected ||
        (target.models?.length >= 2 && Boolean(target.state?.threads?.[switched])))
    );
  }, "model-defaults cold reopen");
  await selectConversation(page, alpha);
  await expectModel("Alpha", "高");
  await selectConversation(page, switched);
  await expectModel("Beta", "无");
  await selectConversation(page, beta);
  await expectModel("Beta", "默认");
  assert.equal(
    modelRequests.length,
    beforeRestart,
    "cold reopen and history navigation cannot replay requests",
  );
  await page.screenshot({
    path: join(scratch, "model-defaults-reopened.png"),
    animations: "disabled",
  });
  await createProjectConversation(page, "workspace");
  await expectModel("Alpha", "高");
  const coldThread = await send(
    "Cold new conversation inherits last accepted Alpha despite history navigation",
    {
      model: "alpha-default",
      effort: "high",
      hasEffort: true,
    },
  );
  const accepted = await waitForAcceptedProjection(
    coldThread,
    "the cold main submission's accepted model reaches the shared projection",
  );
  assert.equal(accepted.modelId, "alpha-default");
  assert.equal(accepted.reasoningEffort, "high");
  const preference = snapshotProject(await state()).lastAcceptedModel;
  assert.equal(preference.modelId, "alpha-default");
  assert.equal(preference.reasoningEffort, "high");
  // A side turn is an explicit user submission, but cannot update the main preference.
  const side = await call("side", {
    projectId,
    sourceThreadId: alpha,
    operation: "start",
    text: "Side preference isolation",
    model: { providerId: provider.id, modelId: "beta-default" },
    parameters: { reasoningEffort: "none" },
  });
  await waitForCoreTurn(side.threadId, {
    text: "Side preference isolation",
    label: "side first reply",
  });
  await call("side", {
    projectId,
    threadId: side.threadId,
    operation: "send",
    text: "Side follow-up cannot update main preference",
  });
  await waitForCoreTurn(side.threadId, {
    text: "Side follow-up cannot update main preference",
    count: 2,
    label: "side follow-up reply",
  });
  assert.deepEqual(
    snapshotProject(await state()).lastAcceptedModel,
    preference,
    "side admission does not replace main preference",
  );
  const secondWorkspace = join(scratch, "second-workspace");
  await mkdir(secondWorkspace);
  execFileSync("git", ["init", "-b", "main"], { cwd: secondWorkspace, stdio: "ignore" });
  await openProjectPath(secondWorkspace);
  await until((snapshot) => {
    const target = snapshot.projects.find((item) => item.root === secondWorkspace);
    return target && (target.state?.connected || target.models?.length > 0);
  }, "second project ready");
  await createProjectConversation(page, "second-workspace");
  await expectModel("Alpha", "高");
  await page.screenshot({
    path: join(scratch, "last-model-cross-project.png"),
    animations: "disabled",
  });
  await createProjectConversation(page, "workspace");
  // A rejected request cannot advance the preference.
  let emptyRejected = false;
  try {
    await call("send", { projectId, threadId: alpha, text: "" });
  } catch {
    emptyRejected = true;
  }
  assert.equal(emptyRejected, true);
  assert.deepEqual(
    snapshotProject(await state()).lastAcceptedModel,
    preference,
    "rejected submission preserves preference",
  );
  recordCheck(
    "Side first/follow-up turns and rejected messages preserve the main preference; a new project inherits the same accepted model/effort",
  );
  await writeFile(
    join(scratch, "model-defaults-after.json"),
    JSON.stringify(await state(), null, 2),
  );
  recordCheck(
    "New conversations inherit last admitted main model/effort; fallback settings, unsent changes and history navigation cannot override it; existing configurations and preference survive cold GUI/Core restart without replay",
  );
  recordCheck(
    "configured high, concrete medium, explicit none, and historical unspecified labels match actual model requests; first strength is selectable",
  );
  await closeGui();
  await stopService();
  await writeFile(
    config,
    `schema_version=1\n[model]\nprovider="legacy"\nname="legacy-alpha"\nreasoning_effort="high"\n[model.providers.legacy]\nname="Legacy"\nendpoint="http://127.0.0.1:${server.address().port}/v1/chat/completions"\nprotocol="chat-completions"\nmodels=[{id="legacy-alpha",display_name="Legacy Alpha",capabilities={tools=true,vision=true,reasoning=true,reasoning_effort_options=["none","minimal","low","medium","high","xhigh"]}},{id="legacy-beta",display_name="Legacy Beta",capabilities={tools=true,vision=true,reasoning=true,reasoning_effort_options=["none","minimal","low","medium","high","xhigh"]}}]\n`,
  );
  await launch();
  await until(
    (snapshot) =>
      snapshot.connection?.state === "ready" &&
      snapshotProject(snapshot)?.models.some((model) => model.modelId === "legacy-alpha"),
    "legacy service default ready",
  );
  await selectConversation(page, alpha);
  await expectModel("alpha-default", "高");
  const missingHistoricalConfig = snapshotProject(await state()).configurations[alpha];
  await button(/^选择模型/).click();
  assert.equal(
    await page.getByRole("radio", { name: "alpha-default", exact: true }).count(),
    0,
    "historical missing identity is retained only in the trigger",
  );
  await page.keyboard.press("Escape");
  assert.deepEqual(
    snapshotProject(await state()).configurations[alpha],
    missingHistoricalConfig,
    "opening the catalog never switches a historical model",
  );
  const beforeLegacy = modelRequests.length;
  await createProjectConversation(page, "workspace");
  assert.equal(await button("发送").isDisabled(), true);
  await chooseModel("Legacy Alpha");
  await expectModel("Legacy Alpha", "高");
  const implicit = await send("Explicit first choice records effective high", {
    model: "legacy-alpha",
    effort: "high",
    hasEffort: true,
  });
  const implicitConfig = snapshotProject(await state()).configurations[implicit];
  assert.deepEqual(implicitConfig.model, { providerId: "legacy", modelId: "legacy-alpha" });
  await settings();
  await setDefault("Legacy Beta", { providerId: "legacy", modelId: "legacy-beta" });
  await button("返回应用").click();
  await expectModel("Legacy Alpha", "高");
  // 放大回执与投影的到达差异，连续编辑断言仍覆盖整个真实保存过程。
  const effortSession = await page.context().newCDPSession(page);
  try {
    await effortSession.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await chooseNone();
  } finally {
    await effortSession.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await effortSession.detach();
  }
  await expectModel("Legacy Alpha", "无");
  await send("Implicit history keeps old identity while configuring effort", {
    model: "legacy-alpha",
    effort: "none",
    hasEffort: true,
  });
  await button(/^选择思考强度/).click();
  await assertComposerActions();
  await page.getByRole("slider", { name: "选择思考强度", exact: true }).fill("5");
  await waitForSavedEffort("极高");
  await page.waitForFunction(
    () => !document.querySelector('button[aria-label^="选择模型"]')?.disabled,
  );
  await chooseEffort("高", "ArrowLeft");
  await page.keyboard.press("Escape");
  await expectModel("Legacy Alpha", "高");
  await send("Implicit explicit high preserves archived model identity", {
    model: "legacy-alpha",
    effort: "high",
    hasEffort: true,
  });
  await closeGui();
  await stopService();
  await launch();
  await until((snapshot) => {
    const target = snapshotProject(snapshot);
    return (
      snapshot.connection?.state === "ready" &&
      target &&
      (target.state?.connected || target.models?.length > 0)
    );
  }, "implicit history cold reopen");
  await selectConversation(page, implicit);
  await expectModel("Legacy Alpha", "高");
  assert.equal(
    snapshotProject(await state()).configurations[implicit]?.defaultModelRevision,
    implicitConfig.defaultModelRevision,
  );
  assert.equal(
    modelRequests.length,
    beforeLegacy + 3,
    "implicit history cold reopen cannot replay requests",
  );
  await createProjectConversation(page, "workspace");
  await expectModel("Legacy Alpha", "高");
  await send("New conversation remembers last accepted model after cold reopen", {
    model: "legacy-alpha",
    effort: "high",
    hasEffort: true,
  });
  assert.equal(
    (await readCoreThread(implicit)).desktop.configuration.defaultModelRevision,
    implicitConfig.defaultModelRevision,
  );
  await page.screenshot({
    path: join(scratch, "implicit-default-reopened.png"),
    animations: "disabled",
  });
  recordCheck(
    "implicit desktop defaults pin model revision and effective effort across global default changes, effort reconfiguration and cold reopen; missing catalog entries retain historical identity",
  );
}
async function verifyComposerPicker() {
  console.log("[model-selection] verifying composer model picker");
  await until(
    (s) =>
      fixtureProject(s)?.state?.connected &&
      fixtureProject(s).models.some((m) => m.providerId === "beta" && m.available),
    "picker fixture catalog ready",
  );
  await button(/^选择模型/).click();
  const menu = page.getByRole("dialog", { name: "选择模型", exact: true });
  await menu.waitFor();
  assert.equal(await menu.getByRole("textbox").count(), 0);
  assert.equal(await menu.getByRole("tab", { name: /agent/i }).count(), 0);
  const alpha = menu.getByRole("tab", { name: "Configured alpha", exact: true });
  const beta = menu.getByRole("tab", { name: "Configured beta", exact: true });
  await alpha.waitFor();
  await beta.click();
  const betaModel = menu.getByRole("radio", { name: "beta-model", exact: true });
  await betaModel.waitFor();
  const left = await beta.boundingBox();
  const right = await betaModel.boundingBox();
  assert.ok(
    left && right && left.x + left.width <= right.x,
    "providers precede models horizontally",
  );
  await page.screenshot({ path: join(scratch, "picker-dark.png"), animations: "disabled" });
  await betaModel.click();
  await button(/^选择思考强度/).click();
  const effortMenu = page.getByRole("dialog", { name: "选择思考强度", exact: true });
  await effortMenu.waitFor();
  await button(/^选择模型/).click();
  await menu.waitFor();
  await effortMenu.waitFor({ state: "hidden" });
  await button(/^选择思考强度/).click();
  await effortMenu.waitFor();
  await menu.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--ui-font-size").trim(),
    ),
    "18px",
  );
  await page.screenshot({ path: join(scratch, "effort-wide.png"), animations: "disabled" });
  for (const name of ["无", "最少", "低", "中", "高", "极高", "最高"])
    assert.equal(await effortMenu.getByRole("button", { name, exact: true }).count(), 1);
  await effortMenu.getByRole("button", { name: "最高", exact: true }).click();
  await page.keyboard.press("Escape");
  // 先建立合法历史，再收窄能力；新草稿会自动选择受支持档位，不能用来验历史拒绝。
  const historyText = "PICKER_MAX_HISTORY";
  await page.getByTestId("chat-input").fill(historyText);
  const beforeHistory = modelRequests.length;
  await button("发送").click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="areal-workbench"]')?.dataset.threadId,
  );
  const effortThread = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
  const historyTurn = await waitForCoreTurn(effortThread, { text: historyText, count: 1 });
  await page.locator(`[data-turn-id="${historyTurn.id}"][data-turn-status="completed"]`).waitFor();
  assert.equal(modelRequests.length, beforeHistory + 1);
  assert.deepEqual(modelRequests.at(-1), { model: "beta-model", effort: "max", hasEffort: true });
  await waitForServiceIdle();
  const providers = await call("providers", { operation: "list" });
  const provider = providers.data.find((entry) => entry.id === "beta");
  assert.ok(provider);
  await call("providers", {
    operation: "saveAndApply",
    expectedRevision: providers.revision,
    authentication: "none",
    provider: {
      ...provider,
      models: provider.models.map((model) => ({
        ...model,
        capabilities: { ...model.capabilities, reasoningEffortOptions: ["low", "high"] },
      })),
    },
  });
  await until(
    (snapshot) =>
      JSON.stringify(
        fixtureProject(snapshot)?.models.find((model) => model.providerId === "beta")
          ?.reasoningEffortOptions,
      ) === JSON.stringify(["low", "high"]),
    "picker capability subset reaches catalog",
  );
  assert.equal(
    (await readCoreThread(effortThread)).desktop.configuration.parameters.reasoningEffort,
    "max",
  );
  assert.match(await button(/^选择思考强度/).innerText(), /最高/);
  const draft = "UNSUPPORTED_EFFORT_DRAFT";
  await page.getByTestId("chat-input").fill(draft);
  const before = modelRequests.length;
  await button("发送").click();
  await page.waitForFunction(
    (text) => document.querySelector('[data-testid="chat-input"]')?.textContent?.includes(text),
    draft,
  );
  await page
    .getByRole("alert")
    .filter({ hasText: /reasoning|强度|推理/i })
    .waitFor();
  assert.equal(
    modelRequests.length,
    before,
    "Core rejects unsupported effort before provider request",
  );
  await button(/^选择思考强度/).click();
  const slider = page.getByRole("slider", { name: "选择思考强度", exact: true });
  assert.equal(await slider.count(), 0, "unsupported historical effort has no slider value");
  assert.deepEqual(
    await effortMenu
      .getByRole("group", { name: "选择思考强度", exact: true })
      .getByRole("button")
      .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label"))),
    ["低", "高"],
  );
  await effortMenu.getByRole("button", { name: "高", exact: true }).click();
  await page.keyboard.press("Escape");
  await button("发送").click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="areal-workbench"]')?.dataset.threadId,
  );
  assert.equal(
    await page.getByTestId("areal-workbench").getAttribute("data-thread-id"),
    effortThread,
  );
  const recoveredTurn = await waitForCoreTurn(effortThread, {
    text: draft,
    count: 2,
    label: "valid effort reaches provider",
  });
  await page
    .locator(`[data-turn-id="${recoveredTurn.id}"][data-turn-status="completed"]`)
    .waitFor();
  assert.equal(modelRequests.length, before + 1);
  assert.deepEqual(modelRequests.at(-1), { model: "beta-model", effort: "high", hasEffort: true });
  for (const theme of ["dark", "light"]) {
    await page.setViewportSize({ width: 1440, height: 960 });
    await button("设置").click();
    await button("外观").click();
    await page
      .getByRole("radio", { name: theme === "dark" ? "深色" : "浅色", exact: true })
      .click();
    await button("返回应用").click();
    await resizeConversation(null, page, 640, 800);
    await button(/^选择模型/).click();
    await page.getByRole("dialog", { name: "选择模型", exact: true }).waitFor();
    await page.screenshot({
      path: join(scratch, `picker-640-18-${theme}.png`),
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
    await button(/^选择思考强度/).click();
    await page.getByRole("dialog", { name: "选择思考强度", exact: true }).waitFor();
    await page.screenshot({
      path: join(scratch, `effort-640-18-${theme}.png`),
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await openSideChat(page);
  const side = page.getByTestId("side-chat-pane").filter({ visible: true });
  await side.getByRole("button", { name: /^选择模型/ }).click();
  await page.getByRole("dialog", { name: "选择模型", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await side.getByRole("button", { name: /^选择思考强度/ }).click();
  await page.getByRole("dialog", { name: "选择思考强度", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  recordCheck(
    "provider navigation and independent effort selection; unsupported effort rejected with draft retained; supported effort reaches local provider",
  );
}
async function verifyComposerFast() {
  console.log("[model-selection] verifying composer fast tier");
  await until(
    (s) =>
      fixtureProject(s)?.state?.connected &&
      fixtureProject(s).models.some((m) => m.providerId === "beta" && m.available),
    "fast fixture catalog ready",
  );
  const chooseModel = async (provider) => {
    await button(/^选择模型/).click();
    const menu = page.getByRole("dialog", { name: "选择模型", exact: true });
    await menu.getByRole("tab", { name: provider, exact: true }).click();
    await menu.getByRole("radio", { name: `${provider}-model`, exact: true }).click();
  };
  const openEffort = async () => {
    await button(/^选择思考强度/).click();
    const menu = page.getByRole("dialog", { name: "选择思考强度", exact: true });
    await menu.waitFor();
    return menu;
  };
  const send = async (text, model, effort, tier, present = true) => {
    const before = modelRequests.length;
    const originalThreadId = await page
      .getByTestId("areal-workbench")
      .getAttribute("data-thread-id");
    await page.getByTestId("chat-input").fill(text);
    await button("发送").click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="areal-workbench"]')?.dataset.threadId,
    );
    const threadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
    if (originalThreadId) assert.equal(threadId, originalThreadId);
    const turn = await waitForCoreTurn(threadId, { text });
    await page.locator(`[data-turn-id="${turn.id}"][data-turn-status="completed"]`).waitFor();
    assert.equal(modelRequests.length, before + 1);
    assert.deepEqual(modelRequests.at(-1), { model, effort, hasEffort: effort !== null });
    assert.deepEqual(wireTiers.at(-1), { value: tier, present });
    return threadId;
  };
  assert.equal(
    await button(/^选择模型/)
      .locator(".composer-model-name")
      .innerText(),
    "alpha-model",
  );
  await send("Unspecified tier inherits provider fast", "alpha-model", null, "fast");
  await chooseModel("beta");
  await send("Inherited fast survives existing thread model change", "beta-model", null, "fast");
  await createProjectConversation(page, "workspace");
  await chooseModel("beta");
  await send("Unspecified tier remains omitted", "beta-model", null, null, false);
  await createProjectConversation(page, "workspace");
  await chooseModel("beta");
  let menu = await openEffort();
  const fast = menu.locator(".composer-fast-toggle");
  await fast.click();
  await assertFastPressed(fast, true);
  await menu.getByRole("button", { name: "高", exact: true }).click();
  await page.keyboard.press("Escape");
  await button(/^选择思考强度/)
    .getByText(/Fast/)
    .waitFor();
  const thread = await send("Fast high draft", "beta-model", "high", "fast");
  menu = await openEffort();
  assert.equal(
    await menu.getByRole("slider", { name: "选择思考强度", exact: true }).getAttribute("max"),
    "1",
  );
  await menu.getByRole("slider", { name: "选择思考强度", exact: true }).fill("0");
  await page.keyboard.press("Escape");
  await send("Fast low existing thread", "beta-model", "low", "fast");
  await chooseModel("alpha");
  await send("Fast survives model change", "alpha-model", null, "fast");
  menu = await openEffort();
  await menu.getByRole("button", { name: "低", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".composer-fast-toggle")?.getAttribute("aria-disabled") !== "true",
  );
  await menu.locator(".composer-fast-toggle").click();
  await assertFastPressed(menu.locator(".composer-fast-toggle"), false);
  await page.keyboard.press("Escape");
  await send("Explicit default overrides provider fast", "alpha-model", "low", "default");
  menu = await openEffort();
  await menu.locator(".composer-fast-toggle").click();
  await assertFastPressed(menu.locator(".composer-fast-toggle"), true);
  await page.keyboard.press("Escape");
  await send("Persist fast", "alpha-model", "low", "fast");
  const beforeRestart = modelRequests.length;
  await closeGui();
  await stopService();
  await launch();
  await until(
    (s) =>
      s.connection?.state === "ready" &&
      fixtureProject(s) &&
      (fixtureProject(s).state?.connected || fixtureProject(s).models?.length > 0),
    "fast cold reopen",
  );
  await selectConversation(page, thread);
  await button(/^选择思考强度/)
    .getByText(/Fast/)
    .waitFor();
  assert.equal(modelRequests.length, beforeRestart, "reopening does not replay requests");
  await send("Persisted fast after restart", "alpha-model", "low", "fast");
  const computedFonts = {};
  for (const theme of ["dark", "light"]) {
    await page.setViewportSize({ width: 1440, height: 960 });
    await button("设置").click();
    await button("外观").click();
    await page
      .getByRole("radio", { name: theme === "dark" ? "深色" : "浅色", exact: true })
      .click();
    await button("返回应用").click();
    await resizeConversation(null, page, 640, 800);
    assert.equal(
      await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--ui-font-size").trim(),
      ),
      "18px",
    );
    menu = await openEffort();
    await assertFastPressed(menu.locator(".composer-fast-toggle"), true);
    await menu.locator(".composer-fast-toggle").click();
    await assertFastPressed(menu.locator(".composer-fast-toggle"), false);
    await page.mouse.move(0, 0);
    await menu.locator(".composer-fast-toggle").hover();
    await page
      .getByRole("tooltip")
      .filter({ hasText: /更多额度或费用/ })
      .waitFor();
    computedFonts[theme] = await menu.locator(".composer-fast-toggle").evaluate((element) => ({
      toggle: getComputedStyle(element).fontSize,
      popover: getComputedStyle(element.closest('[role="dialog"]')).fontSize,
    }));
    assert.ok(parseFloat(computedFonts[theme].toggle) > 0);
    assert.ok(parseFloat(computedFonts[theme].popover) > 0);
    await page.screenshot({
      path: join(scratch, `fast-tooltip-640-18-${theme}.png`),
      animations: "disabled",
    });
    await menu.locator(".composer-fast-toggle").click();
    await assertFastPressed(menu.locator(".composer-fast-toggle"), true);
    await page.screenshot({
      path: join(scratch, `fast-on-640-18-${theme}.png`),
      animations: "disabled",
    });
    await page.keyboard.press("Escape");
  }
  await writeFile(
    join(scratch, "fast-computed-fonts.json"),
    JSON.stringify(computedFonts, null, 2),
  );
  await page.setViewportSize({ width: 1440, height: 960 });
  menu = await openEffort();
  await page.waitForFunction(() => {
    const element = document.querySelector('.composer-effort-menu[role="dialog"]');
    if (!element) return false;
    const style = getComputedStyle(element);
    const bounds = element.getBoundingClientRect();
    return (
      style.opacity === "1" &&
      style.visibility === "visible" &&
      bounds.width > 0 &&
      bounds.height > 0
    );
  });
  await page.screenshot({ path: join(scratch, "fast-wide.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await openSideChat(page);
  const side = page.getByTestId("side-chat-pane").filter({ visible: true });
  await side.getByRole("button", { name: /^选择思考强度/ }).click();
  await page
    .getByRole("dialog", { name: "选择思考强度", exact: true })
    .locator(".composer-fast-toggle")
    .waitFor();
  const sideFast = page
    .getByRole("dialog", { name: "选择思考强度", exact: true })
    .locator(".composer-fast-toggle");
  await page.waitForFunction(
    () => document.querySelector(".composer-fast-toggle")?.getAttribute("aria-disabled") !== "true",
  );
  const sideWasFast = (await sideFast.getAttribute("aria-pressed")) === "true";
  await sideFast.click();
  await assertFastPressed(sideFast, !sideWasFast);
  await page.keyboard.press("Escape");
  await page
    .getByTestId("chat-view")
    .getByRole("button", { name: /^选择思考强度/ })
    .filter({ hasText: /Fast/ })
    .waitFor();
  const beforeFailure = modelRequests.length;
  await page.getByTestId("chat-input").first().fill("FAST_UNSUPPORTED_TIER");
  await page.getByRole("button", { name: "发送", exact: true }).first().click();
  await waitForCoreTurn(thread, {
    text: "FAST_UNSUPPORTED_TIER",
    status: "failed",
    label: "unsupported tier reaches failed state",
  });
  assert.equal(modelRequests.length, beforeFailure + 1, "unsupported tier is not retried");
  assert.deepEqual(wireTiers.at(-1), { value: "fast", present: true });
  recordCheck(
    "Fast tier is independent of effort and model, reaches local provider, overrides provider default, and persists across cold restart; main and Side controls are available",
  );
}
async function assertFastPressed(toggle, pressed) {
  await toggle.waitFor();
  await page.waitForFunction(
    ([expected]) =>
      document.querySelector(".composer-fast-toggle")?.getAttribute("aria-pressed") === expected,
    [String(pressed)],
  );
}
async function runFullModelSelection() {
  console.log("[model-selection] verifying unavailable models and settings");
  const ready = await until(
    (s) => fixtureProject(s)?.state?.connected && fixtureProject(s).models.length === 3,
    "unavailable Core catalog",
  );
  const projectId = fixtureProject(ready).id;
  assert.ok(
    fixtureProject(ready).models.every((m) => m.available === false),
    "the default alias and named entries must all reject unavailable models",
  );
  assert.ok(
    fixtureProject(ready)
      .models.filter((m) => m.providerId)
      .every((m) => m.credentialState === "unavailable"),
  );
  assert.equal(await button("发送").isDisabled(), true, "an empty draft cannot enable sending");
  // 界面的模型目录经 Host 另读，比后台快照晚到；等按钮出现再数。
  await button(/^选择模型/).waitFor();
  assert.equal(
    await button(/^选择模型/).count(),
    1,
    "the selected model remains visible when credentials are missing",
  );
  await page.getByTestId("chat-input").fill("REJECTED_MODEL_DRAFT");
  assert.equal(await button("发送").isDisabled(), true, "a model must be selected before sending");
  assert.match(await page.getByTestId("chat-input").innerText(), /REJECTED_MODEL_DRAFT/);
  await page.getByTestId("chat-input").fill("");
  assert.equal(
    await page.getByRole("radio").count(),
    0,
    "missing-credential and disabled models stay out of the picker",
  );
  assert.equal(requests.length, 0, "unavailable entries cannot send a model request");
  await page.screenshot({
    path: join(scratch, "unavailable-models.png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  const taskDescription = "保留凭据修复前的任务描述";
  const pendingSchedule = await verifyDesktopSchedule(page, webSession.host, taskDescription);
  assert.equal(requests.length, 0, "saving an independent schedule must not contact a model");
  assert.equal((await state()).projects.length, ready.projects.length, "no project is allocated");
  await page.screenshot({
    path: join(scratch, "scheduled-model-recovery.png"),
    animations: "disabled",
  });
  await openModelSettings();
  await page.getByRole("heading", { name: "模型设置", exact: true }).waitFor();
  recordCheck(
    "a missing default-provider credential permits Core connection and model settings without an upstream request",
  );
  await page.locator(".provider-catalog button").filter({ hasText: "theta" }).click();
  let providerStatus = page.getByRole("status", { name: "供应商状态", exact: true });
  await providerStatus.filter({ hasText: /缺少凭据/ }).waitFor();
  assert.match(await providerStatus.innerText(), /缺少凭据/);
  const navigation = page.locator(".provider-navigation");
  assert.equal(
    await navigation.locator(".provider-catalog button small").count(),
    0,
    "provider navigation contains names without credential details",
  );
  assert.deepEqual(
    (await navigation.locator(".provider-catalog button").allTextContents())
      .map((name) => name.trim())
      .sort(),
    ["ChatGPT", "arena", "env", "theta"].sort(),
  );
  assert.deepEqual(
    (await navigation.locator(".provider-catalog-label").allTextContents()).map((name) =>
      name.trim(),
    ),
    ["已启用", "未启用"],
  );
  const separation = await navigation
    .locator(".provider-catalog > section + section")
    .evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        margin: parseFloat(style.marginTop),
        padding: parseFloat(style.paddingTop),
        border: parseFloat(style.borderTopWidth),
      };
    });
  assert.ok(
    separation.margin > 0 && separation.padding > 0 && separation.border >= 1,
    "enabled and disabled provider groups have spacing and a divider",
  );
  await captureModelThemes("provider-navigation");
  await page.locator(".provider-catalog button").filter({ hasText: "theta" }).click();
  assert.match(
    await providerStatus.innerText(),
    /缺少凭据/,
    "credential diagnostics remain in the detail pane",
  );
  recordCheck(
    "provider navigation shows names only in separated enabled and disabled groups; credential diagnostics remain in the detail pane in both themes",
  );

  assert.equal(
    await page.getByRole("status", { name: "模型 theta-model 状态", exact: true }).count(),
    0,
    "compact model rows show the name only",
  );
  assert.equal(await page.getByText("帮助", { exact: true }).count(), 0);
  assert.equal(
    await page.getByRole("tab", { name: "模型", exact: true }).count(),
    0,
    "Connection fields and models share one page",
  );
  assert.equal(
    await page.getByRole("combobox", { name: "新会话默认模型", exact: true }).count(),
    0,
    "the provider page has no global default picker",
  );
  const search = page.getByRole("searchbox", { name: "搜索模型名称或 ID", exact: true });
  const modelRow = page.locator(".provider-model-row").filter({ hasText: "theta-model" });
  assert.ok(
    (await search.boundingBox()).y < (await modelRow.boundingBox()).y,
    "search precedes results",
  );
  await search.fill("absent-model");
  await page.getByText("没有匹配的模型", { exact: true }).waitFor();
  await search.fill("");
  await page.getByRole("button", { name: "模型 theta-model 更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "编辑模型 theta-model", exact: true }).click();
  let editor = page.getByRole("dialog", { name: "编辑模型", exact: true });
  await editor.waitFor();
  const box = await editor.boundingBox();
  assert.ok(
    Math.abs(box.x + box.width / 2 - (await page.evaluate(() => innerWidth)) / 2) < 3,
    "model editor is a centered dialog",
  );
  await editor.getByRole("textbox", { name: "显示名称", exact: true }).fill("Discarded name");
  await editor.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("button", { name: "放弃修改", exact: true }).click();
  assert.equal(await page.getByText("Discarded name", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "模型 theta-model 更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "编辑模型 theta-model", exact: true }).click();
  editor = page.getByRole("dialog", { name: "编辑模型", exact: true });
  assert.equal(await editor.getByRole("spinbutton", { name: "模型温度", exact: true }).count(), 0);
  await editor.getByRole("spinbutton", { name: "模型上下文 Token", exact: true }).fill("500000");
  await editor.getByRole("spinbutton", { name: "模型最大输出 Token", exact: true }).fill("12000");
  await page.screenshot({
    path: join(scratch, "model-editor-dialog.png"),
    animations: "disabled",
  });
  await editor.getByRole("button", { name: "保存模型", exact: true }).click();
  assert.equal(
    await page.getByTestId("provider-base-url").isVisible(),
    true,
    "The same page exposes the connection endpoint",
  );
  assert.equal(
    await button("保存").isEnabled(),
    true,
    "Model edits remain an unsaved provider draft",
  );
  await page.screenshot({
    path: join(scratch, "model-settings-models.png"),
    animations: "disabled",
  });
  recordCheck(
    "provider model search precedes results, centered editor discards edits, and the same page retains the unsaved provider draft",
  );
  await page.getByRole("textbox", { name: "API Key", exact: true }).fill("fixture-key");
  assert.match(
    await providerStatus.innerText(),
    /缺少凭据/,
    "unsaved credentials cannot claim readiness",
  );
  await saveProvider();
  const saved = await untilValue(async () => {
    const list = await call("providers", { operation: "list" });
    return list.credentialStates?.theta === "checking" ? null : list;
  }, "saved provider credential check settles");
  assert.equal(saved.credentialStates.theta, "available");
  assert.deepEqual(
    saved.data.find((p) => p.id === "theta").models[0].parameters,
    { temperature: 0.3, contextWindowTokens: 500000, maxOutputTokens: 12000 },
    "model budget edits persist and preserve API-configured temperature",
  );
  assert.equal(saved.credentialSources.theta, "stored");
  assert.equal(saved.pendingApply, false, "save confirms persistence and Core synchronization");
  await until(
    (s) => fixtureProject(s).models.some((m) => m.available === true),
    "single save makes model available in Core",
  );
  await page.screenshot({
    path: join(scratch, "saved-model-configuration.png"),
    animations: "disabled",
  });
  await button("测试连接").click();
  await page
    .getByText(/模型 theta-model 连接成功|已直连 theta-model|已通过代理连接 theta-model/)
    .waitFor({ timeout: 5000 });
  assert.equal(await button("测试连接").isEnabled(), true);
  await until(
    () => probeRequests.length === 1 && probeRequests[0].closed,
    "successful probe releases the held HTTP stream",
  );
  await page.screenshot({
    path: join(scratch, "connection-probe-terminal.png"),
    animations: "disabled",
  });
  recordCheck(
    "The settings Test connection action succeeds and releases a gateway stream that sends a valid terminal event without closing",
  );
  await button("返回应用").click();
  await createProjectConversation(page, "workspace");
  await page.getByTestId("chat-input").fill("OPEN_PROJECT_CANCEL_DRAFT");
  const projectBeforeCancel = await page
    .getByTestId("areal-workbench")
    .getAttribute("data-project-id");
  await cancelOpenProject();
  assert.equal(
    (await page.getByTestId("chat-input").textContent()).trim(),
    "OPEN_PROJECT_CANCEL_DRAFT",
  );
  assert.equal(
    await page.getByTestId("areal-workbench").getAttribute("data-project-id"),
    projectBeforeCancel,
  );
  assert.equal((await state()).projects.filter((item) => item.root === workspace).length, 1);
  await openProjectPath(workspace);
  assert.equal(
    (await state()).projects.filter((item) => item.root === workspace).length,
    1,
    "opening an existing project does not duplicate it",
  );
  await page.getByTestId("chat-input").fill("");
  await page.screenshot({
    path: join(scratch, "open-project-entry.png"),
    animations: "disabled",
  });
  recordCheck(
    "Projects + opens the existing picker directly; cancel preserves the project and draft; reopening a directory keeps one registration",
  );
  const { task: recovered } = await webSession.host.gatewayRead("schedules.read", {
    taskId: pendingSchedule.taskId,
  });
  assert.equal(recovered.taskId, pendingSchedule.taskId);
  assert.equal(recovered.revision, pendingSchedule.revision);
  assert.equal(recovered.objective, taskDescription);
  assert.deepEqual(recovered.schedule, pendingSchedule.schedule);
  assert.deepEqual(recovered.runs, []);
  assert.equal(requests.length, 0, "repairing credentials must not start a scheduled run");
  await page.screenshot({
    path: join(scratch, "scheduled-model-recovered.png"),
    animations: "disabled",
  });
  recordCheck(
    "the paired browser cannot schedule and a desktop schedule survives credential repair without a project or a model request",
  );
  await createProjectConversation(page, "workspace");
  await button(/^选择模型/).click();
  await (await showModel("theta-model")).click().catch(async (error) => {
    // 超时时带上各项目的应用状态和菜单里实际显示的内容，区分“没应用完”和“应用完了但目录没重读”。
    const status = await call("providers", { operation: "list" });
    const shown = await page.getByRole("radio").allTextContents();
    throw new Error(
      `saved model is not selectable: ${JSON.stringify({
        revision: status.revision,
        pendingApply: status.pendingApply,
        projects: status.projects.map((item) => ({
          root: item.root === workspace ? "workspace" : "other",
          applied: item.applied,
          application: item.application?.kind,
        })),
        shown,
      })}`,
      { cause: error },
    );
  });
  await page.keyboard.press("Escape");
  assert.match(await button(/^选择模型/).innerText(), /theta-model/);
  assert.equal(requests.length, 0, "model selection does not create or send a task");
  await page.getByTestId("chat-input").fill("Use the configured model");
  await button("发送").click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="areal-workbench"]')?.dataset.threadId,
  );
  const configuredThreadId = await page
    .getByTestId("areal-workbench")
    .getAttribute("data-thread-id");
  const configuredTurn = await waitForCoreTurn(configuredThreadId, {
    text: "Use the configured model",
    label: "model turn completes",
  });
  await page
    .locator(`[data-turn-id="${configuredTurn.id}"][data-turn-status="completed"]`)
    .waitFor();
  assert.deepEqual(requests, [
    { model: "theta-model", authenticated: true, authorizationPresent: true },
  ]);
  assert.equal(
    fixtureProject(await state()).configurations[
      Object.keys(fixtureProject(await state()).state.threads)[0]
    ]?.model?.providerId,
    "theta",
    "the newly created Core task uses the chosen model",
  );
  // 重启本次隔离后台，证明凭据从安全存储恢复，而非沿用旧进程的内存。
  await closeGui();
  await stopService();
  await launch();
  // Web 冷重启默认以持久化历史态打开而不自动预热 Core；显式连接目标项目以核验安全存储凭据恢复且不重放请求。
  const reopenedSnapshot = await until(
    (s) => Boolean(fixtureProject(s)),
    "fixture project present after cold reopen",
  );
  await call("connect", { projectId: fixtureProject(reopenedSnapshot).id });
  providerStatus = page.getByRole("status", { name: "供应商状态", exact: true });
  await until(
    (s) =>
      fixtureProject(s)?.state?.connected &&
      fixtureProject(s).models.some((m) => m.providerId === "theta" && m.available === true),
    "saved default credential survives a cold reopen",
  );
  let reopened;
  await until(async () => {
    reopened = await call("providers", { operation: "list" });
    return reopened?.credentialStates?.theta === "available";
  }, "saved default credential check settles after cold reopen");
  assert.equal(reopened.defaultModel.providerId, "theta");
  assert.equal(reopened.credentialSources.theta, "stored");
  assert.equal(reopened.credentialStates.theta, "available");
  assert.equal(requests.length, 1, "reopening does not replay the completed request");
  await page.screenshot({
    path: join(scratch, "reopened-default-credential.png"),
    animations: "disabled",
  });
  recordCheck(
    "the default provider's saved credential survives a cold GUI/backend reopen without replaying a request",
  );
  // 默认凭据恢复已验收；后续启停用例沿用无全局默认项的独立目录前置条件。
  const withoutDefault = await call("providers", {
    operation: "default",
    model: null,
    expectedRevision: reopened.revision,
  });
  assert.equal(withoutDefault.defaultModel, null);
  await waitForServiceIdle();
  let appliedDefault = await call("providers", {
    operation: "apply",
    expectedRevision: withoutDefault.revision,
  });
  assert.equal(appliedDefault.defaultModel, null);
  await until(async () => {
    appliedDefault = await call("providers", { operation: "list" });
    return appliedDefault.pendingApply === false;
  }, "explicit default apply settles");
  assert.equal(appliedDefault.defaultModel, null);
  assert.equal(appliedDefault.pendingApply, false);
  await until(
    (s) => fixtureProject(s).models.length === 2,
    "explicit default cleared for catalog enablement checks",
  );
  await button(/^选择模型/).click();
  assert.equal(
    await page.getByRole("radio", { name: /arena-model/ }).count(),
    0,
    "missing credentials stay hidden in a mixed catalog",
  );
  assert.equal(
    await page.getByRole("radio", { name: "theta-model", exact: true }).isEnabled(),
    true,
  );
  await openModelSettings();
  await page.getByRole("heading", { name: "模型设置", exact: true }).waitFor();
  recordCheck(
    "single save confirms persistence/Core readiness; user chooses a model in the existing Composer and Core executes it",
  );
  // 启用开关、凭据与配置应用分别验收；两个可用模型之间必须能实际切换。
  await page.locator(".provider-catalog button").filter({ hasText: "arena" }).click();
  await page.getByRole("textbox", { name: "API Key", exact: true }).fill("fixture-key");
  // 真实 Core 完成保存/同步后暂留回执，稳定覆盖目录已刷新但设置操作尚未结算的窗口。
  await page.evaluate(installHostTransportBarrier);
  await page.evaluate(() => {
    const gate = (globalThis.modelApplyReceipt = {});
    const barrier = globalThis.createHostTransportBarrier((frame) => {
      if (
        gate.entry ||
        frame.method !== "providers.command" ||
        !["save", "saveAndApply"].includes(frame.params?.operation)
      )
        return null;
      return (gate.entry = { response: "hold" });
    });
    gate.restore = () => barrier.restore();
  });
  await button("保存").click();
  await until(
    (s) => fixtureProject(s).models.every((m) => m.available === true),
    "both models available",
  );
  await page.waitForFunction(
    () =>
      globalThis.modelApplyReceipt?.entry?.responseHit ===
        globalThis.modelApplyReceipt?.entry?.requestId &&
      globalThis.modelApplyReceipt?.entry?.requestId != null,
  );
  assert.equal(
    await button("返回应用").isDisabled(),
    true,
    "back navigation must reflect the pending apply receipt",
  );
  assert.equal(
    await button("常规").isDisabled(),
    true,
    "settings categories share the same navigation admission",
  );
  await page.screenshot({
    path: join(scratch, "apply-pending-navigation.png"),
    animations: "disabled",
  });
  await page.evaluate(() => {
    globalThis.modelApplyReceipt.entry.releaseResponse();
    globalThis.modelApplyReceipt.restore();
    delete globalThis.modelApplyReceipt;
  });
  await button("返回应用").click();
  await page.locator('[data-testid="areal-workbench"][data-view="workspace"]').waitFor();
  recordCheck(
    "settings navigation stays disabled while a real save receipt is pending and returns to the conversation after settlement",
  );
  await button(/^选择模型/).click();
  const arena = await showModel("arena-model");
  assert.equal(await arena.isEnabled(), true);
  await arena.click();
  await page.keyboard.press("Escape");
  const selectedThreadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
  assert.ok(selectedThreadId);
  await until(
    async () =>
      (await readCoreThread(selectedThreadId)).desktop?.configuration?.model?.providerId ===
      "arena",
    "Core accepts Composer model selection",
  );
  await page.getByTestId("chat-input").fill("Use the other configured model");
  await button("发送").click();
  let selectedTurn;
  await until(async () => {
    const thread = await readCoreThread(selectedThreadId);
    selectedTurn = thread.turns.at(-1);
    return thread.turns.length === 2 && selectedTurn?.status === "completed";
  }, "selected model turn completes");
  await page.locator(`[data-turn-id="${selectedTurn.id}"][data-turn-status="completed"]`).waitFor();
  assert.deepEqual(requests.at(-1), {
    model: "arena-model",
    authenticated: true,
    authorizationPresent: true,
  });
  await openModelSettings();
  await page.locator(".provider-catalog button").filter({ hasText: "arena" }).click();
  // 无需认证是同一 Core 文件的编辑；不能继续发送已退役的保存凭据。
  await page
    .getByRole("tablist", { name: "认证方式", exact: true })
    .getByRole("tab", { name: "无需认证", exact: true })
    .click();
  assert.match(await providerStatus.innerText(), /可用/);
  await saveProvider();
  const noAuth = await call("providers", { operation: "list" });
  assert.equal(noAuth.credentialStates.arena, "notRequired");
  assert.equal(noAuth.credentialSources.arena, "none");
  assert.equal(noAuth.data.find((p) => p.id === "arena").apiKeyEnv, undefined);
  assert.match(await providerStatus.innerText(), /可用/);

  const shared = JSON.parse(
    execFileSync(coreBinary, ["config", "models", "read"], {
      env: { ...env, HOME: userHome },
      encoding: "utf8",
    }),
  );
  assert.equal(shared.path, config);
  assert.equal(shared.credentialSources.arena, "none");
  assert.equal(shared.data.find((p) => p.id === "arena").apiKeyEnv, undefined);
  assert.equal((await readFile(config, "utf8")).includes("fixture-key"), false);
  await page
    .getByRole("tablist", { name: "认证方式", exact: true })
    .getByRole("tab", { name: "API Key", exact: true })
    .click();
  await button("保存").click();
  await page.getByText("请填写 API Key，或保留已配置的凭据环境变量。", { exact: true }).waitFor();
  assert.equal(
    (await call("providers", { operation: "list" })).revision,
    noAuth.revision,
    "an empty API Key mode must fail without modifying shared no-auth configuration",
  );
  await page
    .getByRole("tablist", { name: "认证方式", exact: true })
    .getByRole("tab", { name: "无需认证", exact: true })
    .click();
  await page.screenshot({ path: join(scratch, "no-auth-pending.png"), animations: "disabled" });

  await button("返回应用").click();
  await button(/^选择模型/).click();
  await (await showModel("theta-model")).click();
  await page.keyboard.press("Escape");
  await until(
    (s) =>
      fixtureProject(s).configurations[Object.keys(fixtureProject(s).state.threads)[0]]?.model
        ?.providerId === "theta",
    "Core accepts temporary model reselection",
  );
  await button(/^选择模型/).click();
  await (await showModel("arena-model")).click();
  await page.keyboard.press("Escape");
  await until(
    (s) =>
      fixtureProject(s).configurations[Object.keys(fixtureProject(s).state.threads)[0]]?.model
        ?.providerId === "arena",
    "Core accepts no-auth model selection",
  );
  await page.getByTestId("chat-input").fill("Use the provider without authentication");
  await button("发送").click();
  let noAuthTurn;
  await until(async () => {
    const thread = await readCoreThread(selectedThreadId);
    noAuthTurn = thread.turns.at(-1);
    return thread.turns.length === 3 && noAuthTurn?.status === "completed";
  }, "no-auth turn completes");
  await page.locator(`[data-turn-id="${noAuthTurn.id}"][data-turn-status="completed"]`).waitFor();
  assert.deepEqual(requests.at(-1), {
    model: "arena-model",
    authenticated: false,
    authorizationPresent: false,
  });
  await page.screenshot({ path: join(scratch, "no-auth-composer.png"), animations: "disabled" });
  recordCheck(
    "one no-auth save removes the Core credential reference; explicit Composer reselection executes without Authorization",
  );
  await openModelSettings();
  await page.locator(".provider-catalog button").filter({ hasText: /^env/ }).click();
  assert.match(await providerStatus.innerText(), /已停用/);
  await page.getByRole("textbox", { name: "API Key", exact: true }).fill("");
  await page.getByRole("switch", { name: "启用供应商", exact: true }).click();
  await saveProvider();
  await until(
    (s) =>
      fixtureProject(s).models.length === 3 &&
      fixtureProject(s).models.some(
        (model) => model.providerId === "env" && model.available === true,
      ),
    "environment model available after apply",
  );
  assert.equal(
    (await call("providers", { operation: "list" })).credentialSources.env,
    "environment",
    "an empty API Key input preserves the configured environment reference",
  );
  await page.screenshot({
    path: join(scratch, "environment-credential.png"),
    animations: "disabled",
  });
  await button("返回应用").click();
  await button(/^选择模型/).click();
  await (await showModel("env-model")).click();
  await page.keyboard.press("Escape");
  await until(
    (s) =>
      fixtureProject(s).configurations[Object.keys(fixtureProject(s).state.threads)[0]]?.model
        ?.providerId === "env",
    "Core accepts environment model selection",
  );
  await page.getByTestId("chat-input").fill("Use an environment credential");
  await button("发送").click();
  const envTurn = await waitForCoreTurn(selectedThreadId, {
    text: "Use an environment credential",
    count: 4,
    label: "environment turn completes",
  });
  await page.locator(`[data-turn-id="${envTurn.id}"][data-turn-status="completed"]`).waitFor();
  assert.deepEqual(requests.at(-1), {
    model: "env-model",
    authenticated: true,
    authorizationPresent: true,
  });
  recordCheck(
    "Core distinguishes environment credentials, securely stored credentials, and no authentication; Composer executes each applied mode",
  );
  await openModelSettings();
  await page.locator(".provider-catalog button").filter({ hasText: /^env/ }).click();
  await page.getByRole("switch", { name: "启用供应商", exact: true }).click();
  await saveProvider();
  await until((s) => fixtureProject(s).models.length === 2, "environment provider disabled again");
  await page.locator(".provider-catalog button").filter({ hasText: "arena" }).click();
  await page.getByRole("switch", { name: "启用供应商", exact: true }).click();
  assert.match(
    await providerStatus.innerText(),
    /可用/,
    "unsaved toggles cannot change saved status",
  );
  await saveProvider();
  assert.match(await providerStatus.innerText(), /已停用/);

  await until(
    (s) => fixtureProject(s).models.length === 1,
    "disabled provider absent from executable Core catalog",
  );
  await page.screenshot({ path: join(scratch, "disabled-provider.png"), animations: "disabled" });
  await button("返回应用").click();
  const disabledHistory = fixtureProject(await state()).configurations;
  await button(/^选择模型/).click();
  assert.equal(
    await page.getByRole("radio", { name: /arena-model|env-model/ }).count(),
    0,
    "disabled providers and historical placeholders stay hidden",
  );
  assert.equal(
    await page.getByRole("radio", { name: "theta-model", exact: true }).isEnabled(),
    true,
  );
  await page.keyboard.press("Escape");
  assert.deepEqual(
    fixtureProject(await state()).configurations,
    disabledHistory,
    "browsing available models preserves the disabled historical selection",
  );
  assert.match(await button(/^选择模型/).innerText(), /env-model/);
  await openModelSettings();
  await page.locator(".provider-catalog button").filter({ hasText: "theta" }).click();
  await page.getByRole("switch", { name: "启用模型 theta-model", exact: true }).click();
  await saveProvider();
  assert.equal(
    await page.getByRole("switch", { name: "启用模型 theta-model", exact: true }).isChecked(),
    false,
  );

  await until(
    (s) => fixtureProject(s).models.length === 0,
    "disabled model absent from executable Core catalog",
  );
  await button("返回应用").click();
  assert.equal(
    await button(/^选择模型/).count(),
    1,
    "disabled historical identity remains visible",
  );
  assert.match(await button(/^选择模型/).innerText(), /env-model/);
  assert.equal(
    await button(/^选择模型/)
      .locator('[aria-label="模型不可用"]')
      .count(),
    0,
    "model selection does not add an unavailable warning to the trigger",
  );
  recordCheck(
    "Core credential states and saved enablement remain separate from drafts and pending apply; Composer explicitly selects and executes another available model",
  );
  // 空目录是后续场景的夹具准备；离开设置页后再写入，避免其目录刷新与管理命令竞争。
  let providers = await call("providers", { operation: "list" });
  for (const provider of providers.data) {
    await waitForServiceIdle();
    providers = await call("providers", {
      operation: "removeAndApply",
      id: provider.id,
      expectedRevision: providers.revision,
    });
  }
  await createProjectConversation(page, "workspace");
  await until((s) => fixtureProject(s).models.length === 0, "empty Core catalog");
  const fallbackNotice = page.getByRole("status").filter({ hasText: "上次使用的模型" });
  assert.equal(
    await fallbackNotice.count(),
    0,
    "catalog loading does not produce a preference warning",
  );
  assert.equal(await button("发送").isDisabled(), true);
  for (const theme of ["dark", "light"]) {
    await openModelSettings();
    await button("外观").click();
    await page
      .getByRole("radio", { name: theme === "dark" ? "深色" : "浅色", exact: true })
      .click();
    await page.waitForFunction(
      (theme) => document.documentElement.classList.contains(`theme-areal-${theme}`),
      theme,
    );
    await button("返回应用").click();
    for (const width of [1440, 980, 640]) {
      if (width === 640 && (await button("收起侧栏").count())) await button("收起侧栏").click();
      await page.setViewportSize({ width, height: 960 });
      await page.waitForFunction((width) => innerWidth === width, width);
      await page.waitForFunction(() => {
        const bar = document.querySelector(".composer-project-bar")?.getBoundingClientRect();
        const surface = document
          .querySelector(".draft-composer .composer-surface")
          ?.getBoundingClientRect();
        return bar && surface && surface.top <= bar.bottom + 1;
      });
      assert.equal(await fallbackNotice.count(), 0, "missing preference does not add a layout row");
      await assertEmptyModelIndicator();
      await page.screenshot({
        path: join(scratch, `fallback-notice-${theme}-${width}.png`),
        animations: "disabled",
      });
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    if (await button("展开侧栏").count()) await button("展开侧栏").click();
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  recordCheck(
    "Empty model guidance stays on one line within the toolbar in dark/light themes at 1440, 980 and 640 pixels; the project bar stays attached to the composer",
  );
  assert.equal(
    await button(/^选择模型/).count(),
    0,
    "empty catalog has no clickable model configuration control",
  );
  await assertEmptyModelIndicator();
  await assertComposerActions();
  await openModelSettings();
  recordCheck("empty catalog provides neutral guidance and Settings > Models remains accessible");
  await timed("model capabilities", verifyModelCapabilities);
  if (!coreOnly) {
    await timed("model defaults and recovery", () => verifyModelDefaults(projectId));
  }
}
async function runDefaultsOnly() {
  const ready = await until(
    (s) => fixtureProject(s)?.state?.connected,
    "fixture project connected for defaults",
  );
  const projectId = fixtureProject(ready).id;
  await openModelSettings();
  await timed("model defaults and recovery", () => verifyModelDefaults(projectId));
}
async function verifyFirstSendContinuity() {
  await until(
    (snapshot) =>
      fixtureProject(snapshot)?.state?.connected &&
      fixtureProject(snapshot).models.some((model) => model.available),
    "fixture ready",
  );
  const input = page.getByTestId("chat-input");
  const previous = [];
  for (const text of ["EXISTING ONE", "EXISTING TWO"]) {
    if (previous.length) await createProjectConversation(page, "workspace");
    await input.fill(text);
    await button("发送").click();
    await page.waitForFunction(
      () => !!document.querySelector('[data-testid="areal-workbench"]')?.dataset.threadId,
    );
    const id = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
    await waitForCoreTurn(id, { text });
    previous.push(id);
  }
  const secondProject = join(scratch, "other-project");
  await mkdir(secondProject);
  execFileSync("git", ["init", "-b", "main"], { cwd: secondProject, stdio: "ignore" });
  await openProjectPath(secondProject);
  await createProjectConversation(page, "other-project");
  await until(
    (snapshot) =>
      snapshot.projects.find((project) => project.root === secondProject)?.state?.connected,
    "other project ready",
  );
  const text = "FIRST NEW PROJECT MESSAGE";
  await input.fill(text);
  await page.evaluate((text) => {
    window.__sendContinuity = [];
    window.__sendContinuityPhase = "send";
    const record = () => {
      const main = document.querySelector('[data-testid="chat-view"]')?.innerText ?? "";
      window.__sendContinuity.push({
        phase: window.__sendContinuityPhase,
        message: main.includes(text),
        starting: main.includes("正在启动聊天"),
        draft: main.includes("你想让我们在"),
        reading: main.includes("正在读取对话"),
        historyError: main.includes("历史内容加载失败"),
      });
    };
    window.__recordSendContinuity = record;
    new MutationObserver(record).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-thread-id", "data-project-id"],
    });
    record();
  }, text);
  await button("发送").click();
  await until((snapshot) => {
    const project = snapshot.projects.find((item) => item.root === secondProject);
    return (
      project &&
      Object.values(project.state?.threads ?? {}).some((thread) =>
        thread.turns?.some((turn) =>
          turn.items?.some((item) => JSON.stringify(item).includes(text)),
        ),
      )
    );
  }, "new project message projection");
  const project = (await state()).projects.find((item) => item.root === secondProject);
  const thread = Object.values(project.state.threads).find((item) =>
    item.turns?.some((turn) => turn.items?.some((entry) => JSON.stringify(entry).includes(text))),
  );
  let completedTurn;
  await until(async () => {
    const current = await observeCoreThread({
      binary: coreBinary,
      env,
      gui,
      threadId: thread.id,
      project,
      workspace: secondProject,
    });
    completedTurn = current.turns.at(-1);
    return completedTurn?.status === "completed" && JSON.stringify(completedTurn).includes(text);
  }, "new project Core turn completed");
  await page
    .locator(`[data-turn-id="${completedTurn.id}"][data-turn-status="completed"]`)
    .waitFor();
  await page.evaluate(() => {
    window.__sendContinuityPhase = "switch";
    window.__recordSendContinuity();
  });
  await selectConversation(page, previous[0]);
  await selectConversation(page, previous[1]);
  await page.getByText("EXISTING TWO").first().waitFor();
  const observed = await page.evaluate(() => window.__sendContinuity);
  const sent = observed.filter((sample) => sample.phase === "send");
  const preview = sent.findIndex((sample) => sample.starting && sample.message);
  assert.ok(preview >= 0, "first pending preview is shown");
  assert.deepEqual(
    sent.slice(preview).filter((sample) => !sample.message || sample.draft || sample.reading),
    [],
    "first message remains visible until Core projection",
  );
  assert.ok(
    observed.filter((sample) => sample.phase === "switch").every((sample) => !sample.historyError),
    "switching cached conversations does not flash a history error",
  );
  recordCheck(
    "first message stays visible through Core projection and cached conversation switches",
  );
}

try {
  console.log(`[model-selection] evidence: ${scratch}`);
  markPhase("business");
  await launch();
  console.log("[model-selection] creating project conversation");
  await openProjectPath(workspace);
  await createProjectConversation(page, "workspace");
  if (sendContinuity) {
    await verifyFirstSendContinuity();
  } else if (composerFast) {
    await verifyComposerFast();
  } else if (composerPicker) {
    await verifyComposerPicker();
  } else if (capabilitiesOnly) {
    await until(
      (s) => fixtureProject(s)?.state?.connected,
      "fixture project connected for capabilities",
    );
    await openModelSettings();
    await timed("model capabilities", verifyModelCapabilities);
  } else if (defaultsOnly) {
    await runDefaultsOnly();
  } else {
    await runFullModelSelection();
  }
  assert.deepEqual(errors, []);
  passed = true;
  markPhase("business-complete");
} catch (error) {
  failure = error.stack ?? String(error);
  if (page) await captureSmokeFailure(page, scratch, error);
  throw error;
} finally {
  markPhase("cleanup");
  console.log("[model-selection] cleaning up fixtures");
  releaseHeldReply?.();
  const cleanupFailure = (operation, error) => {
    errors.push(`cleanup ${operation}: ${error.message}`);
    passed = false;
    process.exitCode = 1;
  };
  if (webSession) {
    await page
      ?.evaluate(() => {
        globalThis.modelApplyReceipt?.entry?.releaseResponse?.();
        globalThis.modelApplyReceipt?.restore?.();
      })
      .catch((error) => cleanupFailure("release receipt", error));
    // 先断开网页工作台，避免设置页的刷新请求与安全停止竞争。
    await closeGui().catch((error) => cleanupFailure("close Web workbench", error));
  }
  try {
    await stopService();
  } catch (error) {
    cleanupFailure("stop service", error);
  }
  await (
    useFileVault
      ? cleanupFileVault()
      : cleanupSyntheticHostKeychain(env.AREAL_HARNESS_SERVICE_HOME, scratch)
  ).catch((error) => cleanupFailure("cleanup vault", error));
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  markPhase("report");
  const files = [
    "scripts/model-selection-smoke.mjs",
    "renderer/src/settings/ModelSettings.tsx",
    "renderer/src/settings/UnsavedChanges.tsx",
    "renderer/src/settings/SettingsWorkspace.tsx",
    "renderer/src/i18n/IntlProvider.tsx",
    "../../core/config/src/models.rs",
    "../../core/host/src/provider_config.rs",
    "../../core/host/src/workbench_route.rs",
    "../../core/config/src/models.rs",
    "../../core/config/src/lib.rs",
    "../../core/local-service/src/spec.rs",
    "../../core/engine/src/desktop/server.rs",
    "../../core/engine/src/desktop/catalog.rs",
    "../../core/engine/src/desktop/state.rs",
    "../../core/engine/src/default_model.rs",
    "../../core/server/src/lib.rs",
    "../../core/server/src/reload.rs",
    "renderer/src/ComposerModelMenu.tsx",
    "renderer/src/Composer.tsx",
    "renderer/src/ConversationComposer.tsx",
    "renderer/src/DraftComposer.tsx",
    "renderer/src/ProjectlessDraft.tsx",
    "renderer/src/WorktreeStarter.tsx",
    "renderer/src/workspace.layout.css",
    "packages/harness-ui/src/surfaces.css",
    ...Array.from(
      (await readFile(join(gui, "packages/harness-ui/src/surfaces.css"), "utf8")).matchAll(
        /@import "\.\/([^"]+\.css)";/g,
      ),
      ([, path]) => `packages/harness-ui/src/${path}`,
    ),
  ];
  files.push(
    "../../core/engine/src/desktop/model_selection.rs",
    "../../core/engine/src/desktop/queue.rs",
    "../../core/protocol/src/desktop.rs",
    "packages/harness-ui/src/settings/settings-page/model-catalog.css",
    "renderer/src/settings/ModelSettings.layout.css",
    "packages/harness-ui/src/settings/settings-page/model-editor.css",
    "renderer/src/settings/ModelEditor.layout.css",
    "renderer/src/settings/ModelEditor.tsx",
    "renderer/src/TaskDraft.tsx",
    "renderer/src/TaskCenter.tsx",
    "renderer/src/App.tsx",
  );
  files.push(
    "packages/workbench/client/model-selection.ts",
    "renderer/src/i18n/messages/common.ts",
  );
  const hashes = Object.fromEntries(
    await Promise.all(
      files.map(async (file) => [
        file,
        createHash("sha256")
          .update(await readFile(join(gui, file)))
          .digest("hex"),
      ]),
    ),
  );
  const coreUnchanged =
    createHash("sha256")
      .update(await readFile(coreBinary))
      .digest("hex") === coreSha256;
  await writeFile(join(scratch, "model-requests.json"), JSON.stringify(modelRequests, null, 2));
  await writeFile(join(scratch, "wire-tiers.json"), JSON.stringify(wireTiers, null, 2));
  await writeFile(join(scratch, "probe-requests.json"), JSON.stringify(probeRequests, null, 2));
  if (!coreUnchanged) {
    errors.push("Core binary changed during acceptance");
    passed = false;
    process.exitCode = 1;
  }
  await writeFile(
    join(scratch, "manifest.json"),
    JSON.stringify(
      {
        passed,
        checks,
        errors,
        failure,
        stoppedServices,
        timings,
        phase,
        lastCheck: checks.at(-1) ?? null,
        source: execFileSync("git", ["rev-parse", "HEAD"], { cwd: gui, encoding: "utf8" }).trim(),
        hashes,
        core: { binary: coreBinary, sha256: coreSha256, unchanged: coreUnchanged },
        executable: "headless Chromium Web workbench",
        ownerMode: "headless-gui-source",
        actualSurface: "web",
        scope:
          "isolated zero-Electron Web/Core model selection, defaults, and cold recovery; deterministic local authenticated fixture",
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ passed, evidence: scratch, checks, errors }));
  markPhase("report-complete");
}
