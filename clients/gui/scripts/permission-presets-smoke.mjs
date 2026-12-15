import { testBrowserArgs } from "./support/test-browser-args.mts";
import { readHostSnapshot } from "./support/host-observation.mts";
import { makeTempDir } from "./support/temp.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { trackedMkdtemp } from "./support/host-cleanup.cjs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  createProjectConversation,
  selectConversation,
  captureSmokeFailure,
} from "./smoke-navigation.mjs";
import {
  closeSmokeApplication,
  readFixtureHost,
  settleFixtureHostAfterQuit,
} from "./application-cleanup.mjs";
import { readCoreThread as observeCoreThread, withCore } from "./support/core-observation.mjs";
import { openProjectInDesktop } from "./support/journey-fixture.mjs";
import { checkBrowserStartup } from "./browser-startup.mjs";
import { respondToSessionName } from "./model-fixture.mjs";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(gui, "../..");
const require = createRequire(join(gui, "app/package.json"));
const { _electron: electron } = require("playwright-core");
const binary = process.env.AREAL_CORE_BIN || join(root, ".local/dev-bin/areal");
assert.ok(isAbsolute(binary), "AREAL_CORE_BIN must identify the frozen absolute Core path");
assert.equal(
  process.env.AREAL_GUI_EXECUTABLE,
  undefined,
  "This runner accepts source Electron only",
);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const evidenceRoot = join(root, ".scratch/permission-presets-gui");
await mkdir(evidenceRoot, { recursive: true });
const evidence = await trackedMkdtemp(join(evidenceRoot, "run-"));
const stateRoot = await makeTempDir("app-");
const owner = randomUUID();
await writeFile(join(stateRoot, ".owner"), owner);
const workspace = join(stateRoot, "demo");
const userHome = join(stateRoot, "user");
await mkdir(workspace);
await mkdir(join(userHome, ".areal"), { recursive: true });
execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "ignore" });

const presets = [
  { id: "ask", label: "请求审批", resources: "workspace", reviewer: "human" },
  { id: "autoReview", label: "帮我审批", resources: "workspace", reviewer: "model" },
  { id: "fullAccess", label: "完全访问", resources: "deployment", reviewer: "none" },
];
const checks = [],
  errors = [],
  requests = [],
  frames = [],
  threads = [];
const facts = {
  startedAt: new Date().toISOString(),
  stateRoot,
  workspace,
  launches: [],
  cleanup: [],
};
const textOf = (content) =>
  typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("\n");
const model = createServer((request, response) => {
  void (async () => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    if (respondToSessionName(body, response)) return;
    requests.push(body);
    const messages = body.messages ?? [];
    const userIndex = messages.findLastIndex(
      (message) =>
        message.role === "user" &&
        /^(?:permission:(?:ask|autoReview|fullAccess))$/.test(textOf(message.content)),
    );
    const prompt = textOf(messages[userIndex]?.content);
    const results = messages.slice(userIndex + 1).filter((message) => message.role === "tool");
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (delta, finish_reason = null) =>
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    const tool = (id, name, args) => {
      send({
        tool_calls: [
          { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
        ],
      });
      send({}, "tool_calls");
    };
    const done = (text) => {
      send({ content: text });
      send({}, "stop");
    };
    const write = prompt.match(/^permission:(ask|autoReview|fullAccess)$/);
    if (write) {
      if (!results.length)
        tool(`write-${write[1]}`, "fs_create", {
          path: `${write[1]}.txt`,
          text: `PERMISSION_WRITE_${write[1]}`,
        });
      else done(`PERMISSION_OK_${write[1]}`);
    } else throw new Error(`Unexpected fixture prompt: ${prompt}`);
    response.end("data: [DONE]\n\n");
  })().catch((error) => {
    errors.push(`Model fixture: ${error.stack ?? error}`);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
const config = join(userHome, ".areal/config.toml");
await writeFile(
  config,
  `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${model.address().port}/v1/chat/completions"\nmodels=[{id="fixture",enabled=true}]\n`,
);
const deployment = join(stateRoot, "desktop.json");
await writeFile(
  deployment,
  JSON.stringify({
    profiles: [
      {
        id: "fixture",
        revision: "v1",
        displayName: "Fixture",
        instructions: "Use the requested fixture tools and report the result.",
      },
    ],
  }),
);
const env = { ...process.env };
for (const key of Object.keys(env))
  if (/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(key) || key === "ELECTRON_RUN_AS_NODE") delete env[key];
const noProxy = [env.NO_PROXY, env.no_proxy, "127.0.0.1,localhost,::1"].filter(Boolean).join(",");
Object.assign(env, {
  HOME: userHome,
  NO_PROXY: noProxy,
  no_proxy: noProxy,
  AREAL_CORE_BIN: binary,
  AREAL_CORE_USER_HOME: userHome,
  AREAL_GUI_USER_DATA: join(stateRoot, "electron"),
  AREAL_CORE_HOME: join(stateRoot, "core"),
  AREAL_HARNESS_HOME: join(stateRoot, "runtime"),
  AREAL_HARNESS_SERVICE_HOME: join(stateRoot, "registry"),
  AREAL_CORE_CONFIG: config,
  AREAL_CORE_DESKTOP_CONFIG: deployment,
});
const binaryHash = sha(await readFile(binary));
let app,
  page,
  projectId,
  passed = false;
const state = () => readHostSnapshot(page);
const coreObservation = { binary, env, gui, workspace };
const approvals = (thread) =>
  (thread.desktop?.interactions ?? []).filter((item) => item.kind === "approval");
let host;
async function until(predicate, label, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timeout: ${label}`);
}
async function bindProjectGeneration() {
  coreObservation.project = await until(async () => {
    const project = (await state()).projects.find(
      (p) => p.id === projectId && p.root === workspace,
    );
    return project?.core?.serviceGeneration && project;
  }, "selected project Core generation");
}
async function shot(name) {
  await page.screenshot({
    path: join(evidence, `${name}.png`),
    animations: "disabled",
    scale: "css",
  });
  await writeFile(join(evidence, `${name}.aria.txt`), await page.locator("body").ariaSnapshot());
  frames.push(`${name}.png`);
}
async function launch() {
  app = await electron.launch({
    executablePath: process.env.AREAL_ELECTRON_EXECUTABLE || require("electron"),
    args: testBrowserArgs([join(gui, "app")]),
    env,
    timeout: 120000,
  });
  app
    .process()
    .stderr.on(
      "data",
      (chunk) => void writeFile(join(evidence, "electron.stderr.log"), chunk, { flag: "a" }),
    );
  page = await app.firstWindow();
  await page.getByTestId("areal-workbench").waitFor({ timeout: 120_000 });
  await page.evaluate(() => {
    const key = "areal-gui:application-preferences";
    const preferences = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...preferences, nextPromptSuggestions: false }));
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page
    .locator('[data-testid="areal-workbench"][data-startup-ready="true"]')
    .waitFor({ timeout: 120000 });
  host = await until(() => readFixtureHost(env), "original isolated Host");
  const runtime = await app.evaluate(({ app, BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setSize(1440, 960);
    const prefs = window.webContents.getLastWebPreferences();
    return {
      pid: process.pid,
      userData: app.getPath("userData"),
      electron: process.versions.electron,
      chromium: process.versions.chrome,
      node: process.versions.node,
      sandbox: prefs.sandbox,
      contextIsolation: prefs.contextIsolation,
      nodeIntegration: prefs.nodeIntegration,
    };
  });
  assert.equal(runtime.userData, env.AREAL_GUI_USER_DATA);
  assert.equal(runtime.sandbox, true);
  assert.equal(runtime.contextIsolation, true);
  assert.equal(runtime.nodeIntegration, false);
  facts.launches.push(runtime);
  await until(
    () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
    "native main window visible",
  );
  await app.evaluate(({ app, BrowserWindow }) => {
    app.focus({ steal: true });
    BrowserWindow.getAllWindows()[0].focus();
  });
}
async function closeOwned() {
  if (!app) return;
  const pid = app.process().pid;
  host ??= await readFixtureHost(env);
  await app.evaluate(({ dialog }, failed) => {
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1);
      return { response: failed && ["question", "warning"].includes(options.type) ? 1 : 0 };
    };
  }, errors.length > 0);
  await closeSmokeApplication(app);
  const directory = join(evidence, `quit-${pid}`);
  await mkdir(directory);
  const receipt = await settleFixtureHostAfterQuit(binary, env, directory, { host, pid });
  facts.cleanup.push({
    pid,
    hostPid: host?.pid,
    serviceExited: true,
    stopRequestId: receipt?.requestId,
  });
  app = null;
  host = undefined;
}
async function choosePreset(preset, capture = false) {
  await page.getByRole("button", { name: /^更改权限/ }).click();
  const choices = page.getByRole("menuitemradio");
  await choices.first().waitFor();
  assert.equal(
    await choices.count(),
    3,
    "Composer offers exactly three resource and reviewer presets",
  );
  for (const option of presets)
    assert.equal(
      await page.getByRole("menuitemradio", { name: new RegExp(`^${option.label}`) }).isEnabled(),
      true,
    );
  if (capture) await shot("01-three-presets");
  await page.getByRole("menuitemradio", { name: new RegExp(`^${preset.label}`) }).click();
}
async function assertSelectedPreset(preset, label, capture = false) {
  const chooseModel = page.getByRole("button", { name: /^选择模型/ });
  if (await chooseModel.isVisible()) {
    await chooseModel.click();
    await page.getByRole("radio", { name: "fixture", exact: true }).click();
  }
  await page.getByRole("button", { name: /^更改权限/ }).click();
  const choice = page.getByRole("menuitemradio", { name: new RegExp(`^${preset.label}`) });
  assert.equal(await choice.getAttribute("aria-checked"), "true", label);
  const alignment = await choice.evaluate((element) => {
    const row = element.getBoundingClientRect();
    const indicator = element
      .querySelector('[data-slot="dropdown-menu-radio-item-indicator"] svg')
      .getBoundingClientRect();
    return {
      rowCenter: row.y + row.height / 2,
      indicatorCenter: indicator.y + indicator.height / 2,
    };
  });
  facts.indicatorAlignment ??= [];
  facts.indicatorAlignment.push({ label, ...alignment });
  assert.ok(
    Math.abs(alignment.rowCenter - alignment.indicatorCenter) <= 1,
    "permission checkmark is vertically centered in the complete option row",
  );
  if (capture) await shot(capture);
  await page.keyboard.press("Escape");
}
async function send(text) {
  const workbench = page.getByTestId("areal-workbench");
  assert.ok(!(await workbench.getAttribute("data-thread-id")), "send starts from a draft");
  await page.getByTestId("chat-input").fill(text);
  await page.getByTestId("chat-send-button").click();
  return until(() => workbench.getAttribute("data-thread-id"), "UI send creates a new Core Thread");
}
async function completed(threadId) {
  return until(async () => {
    const thread = await readCoreThread(threadId);
    const pending = approvals(thread).find((item) => item.status === "pending");
    if (pending)
      throw new Error(
        `Unexpected approval for ${pending.tool} ${JSON.stringify(pending.effectiveArguments)}`,
      );
    return thread.turns.at(-1)?.status === "completed" ? thread : null;
  }, `completed Thread ${threadId}`);
}
function readCoreThread(threadId) {
  return observeCoreThread({ ...coreObservation, threadId });
}
function assertPreset(configuration, preset) {
  assert.equal(configuration.options.permissionPreset, preset.id);
  assert.equal(configuration.permissions.resources, preset.resources);
  assert.equal(configuration.permissions.reviewer, preset.reviewer);
  assert.equal(configuration.permissions.fullAccessAvailable, true);
}
console.log("Permission preset GUI evidence:", evidence);
try {
  await launch();
  facts.startup = await checkBrowserStartup(app, { binary, userHome, scratch: evidence });
  await openProjectInDesktop(app, page, workspace);
  await page.getByTestId("chat-input").waitFor({ timeout: 60_000 });
  projectId = await page.getByTestId("areal-workbench").getAttribute("data-project-id");
  assert.ok(projectId);
  await bindProjectGeneration();
  const capabilities = await withCore(coreObservation, (client) =>
    client.request("areal/capabilities", {}),
  );
  assert.equal(capabilities.features.permissionPresets, true);
  assert.equal(capabilities.features.permissionFullAccess, true);
  for (const [index, preset] of presets.entries()) {
    await createProjectConversation(page, "demo");
    await assertSelectedPreset(
      index === 0 ? presets[1] : presets[index - 1],
      index === 0
        ? "fresh GUI draft defaults to autoReview"
        : "new chat inherits the last explicit permission choice",
      index === 0 ? "00-default-auto-review" : false,
    );
    await choosePreset(preset, index === 0);
    const threadId = await send(`permission:${preset.id}`);
    threads.push({ threadId, preset: preset.id });
    const thread = await completed(threadId);
    assertPreset(thread.desktop.configuration, preset);
    assertPreset(thread.turns[0].configuration, preset);
    assert.equal(
      await readFile(join(workspace, `${preset.id}.txt`), "utf8"),
      `PERMISSION_WRITE_${preset.id}`,
    );
    assert.equal(
      approvals(thread).length,
      0,
      "ordinary workspace writes require no approval in any preset",
    );
    assert.match(JSON.stringify(thread.turns[0]), new RegExp(`PERMISSION_OK_${preset.id}`));
    await page.getByText(`PERMISSION_OK_${preset.id}`, { exact: true }).waitFor();
    facts[preset.id] = { thread, configuration: thread.desktop.configuration };
  }
  checks.push(
    "Three UI-selected presets reach the first Core Turn atomically; actual workspace writes complete with zero approval interactions.",
  );
  await shot("02-workspace-result");
  await closeOwned();
  const requestCount = requests.length;
  await launch();
  await createProjectConversation(page, "demo");
  await bindProjectGeneration();
  for (const { threadId, preset: id } of threads) {
    await selectConversation(page, threadId);
    const preset = presets.find((item) => item.id === id);
    assertPreset((await readCoreThread(threadId)).desktop.configuration, preset);
    await page.getByRole("button", { name: /^更改权限/ }).click();
    assert.equal(
      await page
        .getByRole("menuitemradio", { name: new RegExp(`^${preset.label}`) })
        .getAttribute("aria-checked"),
      "true",
    );
    await page.keyboard.press("Escape");
  }
  assert.equal(
    requests.length,
    requestCount,
    "reopening histories does not replay model submissions",
  );
  checks.push(
    "All three Core presets and selected menu values survive application quit and reopen without submitting again.",
  );
  await shot("03-reopened-presets");
  await createProjectConversation(page, "demo");
  await assertSelectedPreset(
    presets[2],
    "new chat permission preference survives quit and reopen",
    "04-remembered-full-access",
  );
  await selectConversation(page, threads[2].threadId);
  await choosePreset(presets[0]);
  await until(
    async () =>
      (await readCoreThread(threads[2].threadId)).desktop.configuration?.options
        ?.permissionPreset === "ask",
    "existing chat accepts explicit permission change",
  );
  await createProjectConversation(page, "demo");
  await assertSelectedPreset(
    presets[0],
    "explicit ask selected in an existing chat becomes the new-chat default",
  );
  await closeOwned();
  await launch();
  await createProjectConversation(page, "demo");
  await assertSelectedPreset(
    presets[0],
    "explicit ask preference survives restart",
    "05-remembered-ask",
  );
  assert.equal(
    requests.length,
    requestCount,
    "changing permission preferences never submits a model request",
  );
  checks.push(
    "Fresh chats default to autoReview; all explicit choices become new-chat defaults; fullAccess and explicit ask persist across restarts; checkmarks are vertically centered.",
  );

  const script = join(root, "scripts/shared-host-schedule-smoke.mjs");
  execFileSync(process.execPath, [script, "--tool-audit", "--ask-preset"], {
    stdio: "inherit",
    env: process.env,
  });
  checks.push(
    "Host BrowserService checks Core approval, exact plan and rejected replay for every tool",
  );
  assert.deepEqual(errors, []);
  assert.equal(
    sha(await readFile(binary)),
    binaryHash,
    "Core binary remains frozen across both launches",
  );
  passed = true;
} catch (error) {
  errors.push(error.stack ?? String(error));
  if (page) {
    await captureSmokeFailure(page, evidence, error).catch(() => {});
    await state()
      .then((snapshot) =>
        writeFile(join(evidence, "failure-core-state.json"), JSON.stringify(snapshot, null, 2)),
      )
      .catch(() => {});
    if (app)
      await app
        .evaluate(() => ({
          calls: globalThis.__permissionMainCalls,
          originPrompts: globalThis.__permissionOriginPrompts ?? 0,
        }))
        .then((main) =>
          writeFile(join(evidence, "failure-main-calls.json"), JSON.stringify(main, null, 2)),
        )
        .catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await closeOwned().catch((error) => {
    errors.push(`Cleanup: ${error.stack ?? error}`);
    passed = false;
    process.exitCode = 1;
  });
  for (const server of [model]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  const sourceFiles = [
    "clients/gui/scripts/permission-presets-smoke.mjs",
    "clients/gui/renderer/src/ComposerPermissionMenu.tsx",
    "clients/gui/renderer/src/permissions.ts",
    "clients/gui/renderer/src/settings/applicationSettings.ts",
    "clients/gui/renderer/src/settings/applicationPreferences.ts",
    "clients/gui/renderer/src/Composer.tsx",
    "clients/gui/renderer/src/DraftComposer.tsx",
    "core/host/src/session_commands.rs",
    "core/protocol/src/desktop.rs",
    "clients/gui/app/src/core/main.cjs",
    "core/host/src/browser_service/mod.rs",
    "core/engine/src/permissions.rs",
    "core/engine/src/desktop/interactions.rs",
  ];
  const sourceSHA256 = Object.fromEntries(
    await Promise.all(
      sourceFiles.map(async (name) => [name, sha(await readFile(join(root, name)))]),
    ),
  );
  await writeFile(join(evidence, "model-requests.json"), JSON.stringify(requests, null, 2));
  await writeFile(join(evidence, "facts.json"), JSON.stringify(facts, null, 2));
  const manifest = {
    passed,
    checks,
    errors,
    frames,
    startedAt: facts.startedAt,
    endedAt: new Date().toISOString(),
    sourceHead: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    worktreeStatus: execFileSync("git", ["status", "--short"], { cwd: root, encoding: "utf8" }),
    diffSHA256: sha(
      execFileSync("git", ["diff", "HEAD"], { cwd: root, maxBuffer: 16 * 1024 * 1024 }),
    ),
    sourceSHA256,
    coreBinary: binary,
    coreBinarySHA256: binaryHash,
    coreBinarySHA256After: sha(await readFile(binary)),
    os: process.platform,
    arch: process.arch,
    node: process.version,
    fixtureVersion: 1,
    entrypoint: "node clients/gui/scripts/permission-presets-smoke.mjs",
    scope: "source Electron, real Host/Core/Runtime and deterministic SSE model",
    injectedBoundaries: ["Native project picker returns only the owned workspace"],
    unverified: [
      "real provider and reviewer inference",
      "live public search websites",
      "physical keyboard/mouse",
      "packaged or signed application",
      "other operating systems",
    ],
  };
  if (passed) {
    assert.deepEqual(
      facts.cleanup.map(({ pid }) => pid),
      facts.launches.map(({ pid }) => pid),
    );
    assert.ok(facts.cleanup.every((entry) => entry.serviceExited && entry.stopRequestId));
    assert.equal(await readFile(join(stateRoot, ".owner"), "utf8"), owner);
    await rm(stateRoot, { recursive: true });
    manifest.stateRemoved = true;
  }
  await writeFile(join(evidence, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ passed, checks, errors, evidence }, null, 2));
}
