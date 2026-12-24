import { callHost } from "./support/host-command-test-helper.mts";
import { readFixtureHost, settleFixtureHostAfterQuit } from "./application-cleanup.mjs";
import { readCoreThread } from "./support/core-observation.mjs";
import { fixtureWorkbench } from "./support/desktop-fixture.mjs";
import { openProjectInDesktop } from "./support/journey-fixture.mjs";
import { makeTempDir } from "./support/temp.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureSmokeFailure,
  createProjectConversation,
  selectConversation,
} from "./smoke-navigation.mjs";
import { CoreClient } from "../packages/runtime-client/core.js";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(gui, "../..");
const require = createRequire(join(gui, "app/package.json"));
const { _electron: electron } = require("playwright-core");
async function waitForProcessExit(pid) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Fixture process did not exit");
}
const WebSocket = require("ws");
const binary = process.env.AREAL_CORE_BIN;
const activeSaveOnly = process.argv.includes("--active-save");
assert.ok(
  binary && resolve(binary) === binary,
  "Set AREAL_CORE_BIN to an existing absolute fixed Core build",
);
assert.equal(
  process.env.AREAL_GUI_EXECUTABLE,
  undefined,
  "This runner validates the source Electron application",
);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const sourceFiles = [
  "../../core/host/src/provider_config.rs",
  "../../core/config/src/models.rs",
  "../../core/host/src/model_application.rs",
  "renderer/src/settings/ModelSettings.tsx",
  "scripts/provider-hot-apply-smoke.mjs",
  "renderer/dist/index.html",
];
const sourceHashes = Object.fromEntries(
  await Promise.all(sourceFiles.map(async (file) => [file, sha(await readFile(join(gui, file)))])),
);
const coreHashes = Object.fromEntries(
  await Promise.all(
    ["areal", "areal-runtime", "areal-runtime-fs"].map(async (name) => [
      name,
      sha(await readFile(join(dirname(binary), name))),
    ]),
  ),
);
const scratch = await makeTempDir("areal-provider-hot-");
const workspace = join(scratch, "demo");
const userHome = join(scratch, "user");
const config = join(userHome, ".areal/config.toml");
await mkdir(workspace);
await mkdir(dirname(config), { recursive: true });
execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "ignore" });
const secrets = {
  first: `fixture-hot-first-${randomUUID()}`,
  second: `fixture-hot-second-${randomUUID()}`,
};
const requests = [],
  checks = [],
  errors = [],
  identities = [],
  receipts = [],
  guiProcesses = [];
const ownedPids = new Set();
let heldResponse;
const activeSaveEvidence = { released: false };
function finishResponse(response) {
  response.end(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  );
}
function releaseHeldResponse() {
  if (heldResponse && !activeSaveEvidence.released) {
    activeSaveEvidence.released = true;
    finishResponse(heldResponse);
  }
}
const server = createServer(async (request, response) => {
  try {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({ data: [{ id: "fixture-model" }, { id: "fixture-added-model" }] }),
      );
      return;
    }
    assert.equal(request.url, "/v1/chat/completions", "Only the local model endpoint is available");
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    const credential =
      Object.keys(secrets).find(
        (label) => request.headers.authorization === `Bearer ${secrets[label]}`,
      ) ?? "unknown";
    const kind = payload.messages?.some(
      (message) =>
        message.role === "system" &&
        JSON.stringify(message.content).includes("Generate a concise semantic session title"),
    )
      ? "sessionName"
      : "turn";
    const markers = JSON.stringify(payload.messages).match(
      /HOT_(?:FIRST_CONVERSATION|OLD_CONVERSATION_AFTER_ROTATION|NEW_CONVERSATION_AFTER_ROTATION|EXPLICIT_SEND_AFTER_REOPEN|ACTIVE_SAVE|AFTER_ACTIVE_SAVE)/g,
    );
    requests.push({ model: payload.model, credential, kind, marker: markers?.at(-1) ?? null });
    assert.notEqual(
      credential,
      "unknown",
      "A request must use one of this runner's synthetic credentials",
    );
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "HOT_APPLY_OK" }, finish_reason: null }] })}\n\n`,
    );
    if (kind === "turn" && markers?.at(-1) === "HOT_ACTIVE_SAVE") {
      heldResponse = response;
      response.on("close", () => {
        activeSaveEvidence.responseClosed = true;
      });
    } else finishResponse(response);
  } catch (error) {
    errors.push(`Model fixture: ${error.message}`);
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: "Synthetic model request rejected" } }));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
await writeFile(
  config,
  `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture-model"\n[model.providers.fixture]\nname="Hot apply fixture"\nenabled=true\nendpoint="${baseUrl}/chat/completions"\nprotocol="chat-completions"\napi_key_env="AREAL_CREDENTIAL_HOT_MISSING"\nmodels=[{id="fixture-model",enabled=true}]\n`,
);
const env = { ...process.env };
for (const key of Object.keys(env))
  if (/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(key) || key === "ELECTRON_RUN_AS_NODE") delete env[key];
Object.assign(env, {
  HOME: userHome,
  AREAL_HARNESS_HOME: join(scratch, "registry"),
  AREAL_CORE_CONFIG: config,
  AREAL_CORE_BIN: binary,
  AREAL_CORE_USER_HOME: userHome,
  AREAL_GUI_USER_DATA: join(scratch, "electron"),
  AREAL_CORE_HOME: join(scratch, "core"),
  AREAL_HARNESS_SERVICE_HOME: join(scratch, "registry"),
});
env.NO_PROXY = env.no_proxy = [env.NO_PROXY, env.no_proxy, "127.0.0.1", "localhost"]
  .filter(Boolean)
  .join(",");
let app,
  page,
  originalHost,
  quitPid,
  projectId,
  passed = false,
  cleanup;
const button = (name) => page.getByRole("button", { name, exact: true });
const thread = (threadId) => readCoreThread({ binary, env, gui, workspace, threadId });
const providers = () => fixtureWorkbench(page, "providers.read", { operation: "list" });
async function until(read, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timeout: ${label}`);
}
async function command(name, params) {
  return callHost(page, name, params);
}
const cli = (args) =>
  JSON.parse(execFileSync(binary, [...args, "--json"], { env, encoding: "utf8", timeout: 20000 }));
async function settled() {
  const status = await page.evaluate(() =>
    globalThis[Symbol.for("areal.host.read")].call("serviceStatus", {}),
  );
  return (
    status.connected &&
    status.starting === 0 &&
    !status.providerUpdating &&
    !status.busy &&
    status.projects.some((project) => project.root === workspace && project.started)
  );
}
async function coreRead() {
  const records = cli(["service", "list"]);
  const ready = (records.data ?? records).filter(
    (item) => item.workspace === workspace && item.state === "ready",
  );
  assert.equal(ready.length, 1, "one ready Core owns the original workspace");
  const [descriptor] = ready;
  assert.equal(descriptor.workspace, workspace);
  assert.equal(descriptor.dataDir, join(env.AREAL_CORE_HOME, projectId, "state"));
  assert.equal(descriptor.state, "ready");
  const auth = JSON.parse(await readFile(descriptor.authFile, "utf8"));
  const token = auth.principals.find((principal) =>
    ["observe", "interact", "manage"].every((permission) =>
      principal.permissions?.includes(permission),
    ),
  )?.token;
  assert.equal(typeof token, "string");
  const client = new CoreClient({
    createSocket: () =>
      new WebSocket(descriptor.endpoint, {
        headers: { Authorization: `Bearer ${token}` },
        followRedirects: false,
        maxPayload: 4 * 1024 * 1024,
      }),
  });
  try {
    await client.connect();
    const status = await client.request("areal/server/status");
    const catalog = await client.request("areal/model/list");
    const providers = await client.request("areal/provider/list");
    return { descriptor, status, catalog, providers };
  } finally {
    client.close();
  }
}
function runtimePids(hostPid) {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
      return match
        ? { pid: Number(match[1]), parent: Number(match[2]), executable: basename(match[3]) }
        : null;
    })
    .filter(Boolean);
  const descendants = new Set([hostPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows)
      if (descendants.has(row.parent) && !descendants.has(row.pid)) {
        descendants.add(row.pid);
        changed = true;
      }
  }
  return rows
    .filter((row) => descendants.has(row.pid) && row.executable === "areal-runtime")
    .map((row) => row.pid)
    .sort((a, b) => a - b);
}
async function identity(label, { active = false } = {}) {
  if (!active) await until(settled, `${label} backend settles`);
  const host = await readFixtureHost(env);
  assert.equal(host?.generation, originalHost.generation);
  assert.equal(host?.pid, originalHost.pid);
  const resources = await command("resources", { operation: "inspect" });
  const { descriptor, status } = await coreRead();
  const value = {
    sharedHostPid: host.pid,
    sharedHostGeneration: host.generation,
    instanceId: descriptor.serviceId,
    coreGeneration: descriptor.generation,
    hostPid: descriptor.hostPid,
    corePid: descriptor.corePid,
    runtimePids: runtimePids(descriptor.hostPid),
    runtimeEpoch: status.runtime?.runtimeEpoch,
  };
  assert.equal(typeof value.sharedHostGeneration, "string", "Read the native Host generation");
  assert.equal(typeof value.runtimeEpoch, "string", "Read the actual Runtime epoch");
  assert.equal(value.runtimePids.length, 1, "Observe exactly the Runtime owned by this Core Host");
  assert.equal(
    resources.find((target) => target.projectId === projectId)?.generation,
    value.coreGeneration,
  );
  for (const pid of [value.sharedHostPid, value.hostPid, value.corePid, ...value.runtimePids]) {
    process.kill(pid, 0);
    ownedPids.add(pid);
  }
  identities.push({ label, ...value });
  await writeFile(join(scratch, "process-identities.json"), JSON.stringify(identities, null, 2));
  return value;
}
function unchanged(before, after, label) {
  for (const key of [
    "sharedHostPid",
    "sharedHostGeneration",
    "instanceId",
    "coreGeneration",
    "hostPid",
    "corePid",
    "runtimeEpoch",
  ])
    assert.equal(after[key], before[key], `${label} must hot apply without changing ${key}`);
  assert.deepEqual(
    after.runtimePids,
    before.runtimePids,
    `${label} must preserve the actual owned Runtime PID`,
  );
  for (const pid of [before.sharedHostPid, before.hostPid, before.corePid, ...before.runtimePids])
    process.kill(pid, 0);
}
async function openSettings(name = "Hot apply fixture") {
  await button("设置").click();
  await page.getByRole("heading", { name: "模型设置", exact: true }).waitFor();
  await page.locator(".provider-catalog button").filter({ hasText: name }).click();
  assert.equal(
    await page.getByRole("tab", { name: "连接配置", exact: true }).count(),
    0,
    "Provider connection and models share one page",
  );
}
async function saveProvider(label) {
  const before = await identity(`${label} before`);
  await button("保存").click();
  await button("返回应用").click({ trial: true, timeout: 180000 });
  await until(
    async () => (await button("保存").isDisabled()) && (await button("返回应用").isEnabled()),
    `${label} UI save completion`,
    180000,
  );
  const saved = await until(async () => {
    const result = await providers();
    return result.pendingApply ? null : result;
  }, `${label} actual Core application`);
  const core = await coreRead();
  receipts.push({
    label,
    revision: saved.revision,
    pendingApply: saved.pendingApply,
    projects: saved.projects,
    catalog: core.catalog.data,
    providers: core.providers.data,
  });
  await writeFile(join(scratch, "apply-receipts.json"), JSON.stringify(receipts, null, 2));
  assert.equal(saved.pendingApply, false, "UI save completion requires an applied Core catalog");
  assert.equal(saved.credentialStates.fixture, "available");
  assert.equal(saved.credentialSources.fixture, "stored");
  assert.equal(saved.projects.find((item) => item.projectId === projectId)?.applied, true);
  const model = core.catalog.data.find(
    (item) => item.providerId === "fixture" && item.modelId === "fixture-model",
  );
  assert.equal(
    model?.available,
    true,
    "The actual Core model must be available when UI reports completion",
  );
  assert.equal(model.credentialState, "available");
  assert.equal(
    saved.data
      .find((item) => item.id === "fixture")
      ?.models.some((model) => model.id === "fixture-model"),
    true,
    "Host catalog exposes the model persisted by the settings UI",
  );
  unchanged(before, await identity(`${label} after`), label);
  return saved;
}
async function chooseModel(model = "fixture-model") {
  await button(/^选择模型/).click();
  await page.getByRole("radio", { name: model, exact: true }).click();
  await page.keyboard.press("Escape");
}
async function send(marker, expectedCredential, model = "fixture-model") {
  const before = requests.filter((request) => request.kind === "turn").length;
  await page.getByTestId("chat-input").fill(marker);
  await button("发送").click();
  await until(
    async () => await page.getByTestId("areal-workbench").getAttribute("data-thread-id"),
    "submitted thread identity",
  );
  const threadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
  await until(
    async () =>
      (await thread(threadId)).turns.at(-1)?.status === "completed" &&
      requests.filter((request) => request.kind === "turn").length === before + 1,
    `${marker} completed`,
  );
  assert.deepEqual(requests.filter((request) => request.kind === "turn").at(-1), {
    model,
    credential: expectedCredential,
    kind: "turn",
    marker,
  });
  await page.getByText("HOT_APPLY_OK", { exact: true }).last().waitFor();
  return threadId;
}
async function launch() {
  app = await electron.launch({
    executablePath: require("electron"),
    args: [join(gui, "app")],
    env,
    timeout: 120000,
  });
  const process = app.process();
  guiProcesses.push(process);
  process.stderr?.on("data", (bytes) =>
    appendFileSync(join(scratch, `electron-${process.pid}.stderr.log`), bytes),
  );
  process.stdout?.on("data", (bytes) =>
    appendFileSync(join(scratch, `electron-${process.pid}.stdout.log`), bytes),
  );
  page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page
    .locator('[data-testid="areal-workbench"][data-startup-ready="true"]')
    .waitFor({ timeout: 120000 });
  originalHost = await until(() => readFixtureHost(env), "original isolated Host");
  await app.evaluate(({ dialog, BrowserWindow }) => {
    dialog.showMessageBox = async () => ({ response: 1 });
    BrowserWindow.getAllWindows()[0].setSize(1440, 960);
  });
}
async function closeGui() {
  if (!app) return;
  if (page && !page.isClosed()) {
    const discard = button("取消修改");
    if ((await discard.isVisible()) && (await discard.isEnabled())) {
      await discard.click();
      await button("放弃修改并继续").click();
    }
  }
  const current = app;
  const process = current.process();
  quitPid = process.pid;
  if (process.exitCode === null) {
    await current
      .evaluate(({ Menu }) => {
        const quit = Menu.getApplicationMenu().items[0].submenu.items.find(
          (item) => item.label === "退出 AReaL Harness",
        );
        if (!quit) throw new Error("Safe application quit menu is missing");
        quit.click();
      })
      .catch(async (error) => {
        await until(() => process.exitCode !== null, "owned GUI exit after channel closes").catch(
          () => {
            throw error;
          },
        );
      });
  }
  await until(() => process.exitCode !== null, "owned GUI exits");
  app = undefined;
}
async function stopOwnedService() {
  if (!quitPid) return;
  const directory = join(scratch, `quit-${quitPid}`);
  await mkdir(directory);
  await settleFixtureHostAfterQuit(binary, env, directory, { host: originalHost, pid: quitPid });
  for (const pid of ownedPids) await waitForProcessExit(pid);
  originalHost = undefined;
  quitPid = undefined;
}
async function persistedCredentials(expected) {
  const value = await providers();
  const item = value.data.find((item) => item.id === "fixture");
  const canonical = await readFile(config, "utf8");
  assert.equal(value.path, config);
  assert.ok(
    item.apiKeyEnv?.startsWith("AREAL_CREDENTIAL_"),
    "Canonical configuration stores an immutable credential reference",
  );
  assert.equal(canonical.includes(item.apiKeyEnv), true);
  const vault = JSON.parse(
    await readFile(join(env.AREAL_CORE_HOME, "provider-credentials.json"), "utf8"),
  );
  const matches = await app.evaluate(
    ({ safeStorage }, { vault, references, values }) => {
      if (
        !safeStorage.isEncryptionAvailable() ||
        safeStorage.getSelectedStorageBackend?.() === "basic_text"
      )
        return null;
      return Object.fromEntries(
        Object.entries(references).map(([label, reference]) => [
          label,
          typeof vault.keys[reference] === "string" &&
            safeStorage.decryptString(Buffer.from(vault.keys[reference], "base64")) ===
              values[label],
        ]),
      );
    },
    {
      vault,
      references: expected,
      values: Object.fromEntries(Object.keys(expected).map((label) => [label, secrets[label]])),
    },
  );
  for (const label of Object.keys(expected))
    assert.equal(matches?.[label], true, `The ${label} credential is encrypted and recoverable`);
  return item.apiKeyEnv;
}
async function scanSecrets(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await scanSecrets(path);
    else if (entry.isFile() && /\.(json|toml|log|txt)$/.test(entry.name)) {
      const body = await readFile(path, "utf8");
      for (const [label, secret] of Object.entries(secrets))
        assert.equal(
          body.includes(secret),
          false,
          `Plaintext ${label} credential leaked into ${path}`,
        );
    }
  }
}
console.log("Provider hot apply evidence:", scratch);
providerHotApplyChecks: try {
  await launch();
  await page.evaluate(() => {
    const key = "areal-gui:application-preferences";
    const preferences = JSON.parse(localStorage.getItem(key) || "{}");
    localStorage.setItem(key, JSON.stringify({ ...preferences, nextPromptSuggestions: false }));
  });
  await page.reload();
  await page.getByTestId("areal-workbench").waitFor();
  await openProjectInDesktop(app, page, workspace);
  await page.getByTestId("chat-input").waitFor();
  projectId = await page.getByTestId("areal-workbench").getAttribute("data-project-id");
  assert.ok(projectId);
  await until(settled, "initial project work settled");
  assert.equal(
    (await coreRead()).catalog.data.find((item) => item.providerId === "fixture")?.available,
    false,
  );
  assert.equal(requests.length, 0);
  await openSettings();
  await page.getByRole("textbox", { name: "API Key", exact: true }).fill(secrets.first);
  const first = await saveProvider("first credential save");
  const firstReference = first.data.find((item) => item.id === "fixture").apiKeyEnv;
  await persistedCredentials({ first: firstReference });
  const revealsBefore = await providers();
  await button("显示 API Key").click();
  await button("隐藏 API Key").waitFor();
  assert.equal(
    (await page.getByTestId("provider-api-key").inputValue()) === secrets.first,
    true,
    "Explicit eye action decrypts the actual saved synthetic key",
  );
  assert.equal(
    await button("保存").isDisabled(),
    true,
    "Viewing a stored credential is not a configuration edit",
  );
  await button("隐藏 API Key").click();
  assert.equal(await page.getByTestId("provider-api-key").inputValue(), "");
  assert.equal(await page.getByTestId("provider-api-key").getAttribute("placeholder"), "••••••••");
  assert.equal((await providers()).revision, revealsBefore.revision);
  checks.push(
    "The trusted Electron eye action reveals the encrypted saved fixture key; hiding clears the input without a save or configuration revision change",
  );
  await page.screenshot({ path: join(scratch, "first-save-applied.png"), animations: "disabled" });
  checks.push(
    "UI save persists the encrypted credential and applies an available Core catalog without restarting desktop, Core Host, Core or Runtime",
  );
  await button("返回应用").click();
  await createProjectConversation(page, "demo");
  await chooseModel();
  if (activeSaveOnly) {
    const before = await identity("active save before");
    const canonicalBefore = await readFile(config, "utf8");
    await page.getByTestId("chat-input").fill("HOT_ACTIVE_SAVE");
    await button("发送").click();
    await until(() => heldResponse, "original synthetic SSE request is held");
    const threadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
    await until(
      async () => (await thread(threadId)).turns.at(-1)?.status === "inProgress",
      "original turn remains active",
    );
    const originalThread = await thread(threadId);
    const original = originalThread.desktop.configuration;
    const originalTurn = originalThread.turns.at(-1).configuration;
    const appliedBefore = (await coreRead()).status.configuration.applied;
    activeSaveEvidence.before = {
      threadId,
      configuration: original,
      turnConfiguration: originalTurn,
      applied: appliedBefore,
    };
    await openSettings();
    await page
      .getByRole("textbox", { name: "供应商名称", exact: true })
      .fill("Hot apply fixture edited during turn");
    await page.getByRole("textbox", { name: "API Key", exact: true }).fill(secrets.second);
    assert.equal(await page.getByRole("tab", { name: "模型", exact: true }).count(), 0);
    await button("添加模型").click();
    await page.getByRole("textbox", { name: "模型 ID", exact: true }).fill("fixture-added-model");
    await button("保存模型").click();
    await button("保存").click();
    await until(async () => await button("返回应用").isEnabled(), "active save UI settles");
    const saved = await providers();
    const coreWhileActive = await coreRead();
    const current = await thread(threadId);
    activeSaveEvidence.afterSave = {
      revision: saved.revision,
      pendingApply: saved.pendingApply,
      provider: saved.data.find((item) => item.id === "fixture"),
      applied: coreWhileActive.status.configuration.applied,
      configuration: current.desktop.configuration,
      turn: current.turns.at(-1),
      alerts: await page.getByRole("alert").allTextContents(),
      savedIndicator: await button("保存").isDisabled(),
    };
    await writeFile(join(scratch, "active-save.json"), JSON.stringify(activeSaveEvidence, null, 2));
    await page.screenshot({
      path: join(scratch, "active-save-result.png"),
      animations: "disabled",
    });
    assert.notEqual(
      saved.revision,
      first.revision,
      "Saving provider and model edits during an active turn must persist a new canonical revision",
    );
    assert.notEqual(await readFile(config, "utf8"), canonicalBefore);
    assert.equal(
      saved.data.find((item) => item.id === "fixture").name,
      "Hot apply fixture edited during turn",
    );
    assert.ok(
      saved.data
        .find((item) => item.id === "fixture")
        .models.some((item) => item.id === "fixture-added-model"),
    );
    assert.equal(
      saved.pendingApply,
      true,
      "Busy Core application is honestly deferred after persistence",
    );
    assert.equal(
      await button("保存").isDisabled(),
      true,
      "The persisted draft must no longer require another Save",
    );
    assert.deepEqual(coreWhileActive.status.configuration.applied, appliedBefore);
    assert.equal(
      coreWhileActive.status.activeTurns.some((turn) => turn.threadId === threadId),
      true,
    );
    assert.equal(current.turns.at(-1).status, "inProgress");
    assert.deepEqual(current.desktop.configuration, original);
    assert.deepEqual(current.turns.at(-1).configuration, originalTurn);
    assert.equal(
      activeSaveEvidence.responseClosed,
      undefined,
      "Saving cannot cancel the held original request",
    );
    assert.equal(activeSaveEvidence.released, false);
    unchanged(
      before,
      await identity("active save persisted", { active: true }),
      "save during active turn",
    );
    const secondReference = saved.data.find((item) => item.id === "fixture").apiKeyEnv;
    assert.notEqual(secondReference, firstReference);
    await persistedCredentials({ first: firstReference, second: secondReference });
    await button("返回应用").click();
    releaseHeldResponse();
    await until(
      async () => (await thread(threadId)).turns.at(-1)?.status === "completed",
      "original turn completes only after fixture release",
    );
    await until(async () => {
      const core = await coreRead();
      return (
        core.status.configuration.applied.revision === saved.revision &&
        core.catalog.data.some(
          (item) =>
            item.providerId === "fixture" &&
            item.modelId === "fixture-added-model" &&
            item.available,
        )
      );
    }, "saved revision applies automatically without another UI save");
    const applied = await providers();
    assert.equal(applied.pendingApply, false);
    assert.deepEqual((await thread(threadId)).desktop.configuration, original);
    unchanged(
      before,
      await identity("active save automatically applied"),
      "deferred automatic apply",
    );
    assert.deepEqual(
      requests.filter((request) => request.kind === "turn"),
      [{ model: "fixture-model", credential: "first", kind: "turn", marker: "HOT_ACTIVE_SAVE" }],
    );
    await createProjectConversation(page, "demo");
    await chooseModel("fixture-added-model");
    await send("HOT_AFTER_ACTIVE_SAVE", "second", "fixture-added-model");
    activeSaveEvidence.afterApply = {
      revision: applied.revision,
      pendingApply: applied.pendingApply,
      applied: (await coreRead()).status.configuration.applied,
    };
    checks.push(
      "Active-turn UI save persists name, added model and rotated key, leaves the running request and configuration unchanged, then applies automatically and executes the added model with the new key",
    );
    assert.deepEqual(errors, []);
    passed = true;
    break providerHotApplyChecks;
  }
  const oldThread = await send("HOT_FIRST_CONVERSATION", "first");
  const oldConfiguration = (await thread(oldThread)).desktop.configuration;
  assert.equal(oldConfiguration.model.providerId, "fixture");

  await openSettings();
  await page.getByRole("textbox", { name: "API Key", exact: true }).fill(secrets.second);
  const second = await saveProvider("credential rotation");
  const secondReference = second.data.find((item) => item.id === "fixture").apiKeyEnv;
  assert.notEqual(secondReference, firstReference, "Rotation creates a new immutable reference");
  await persistedCredentials({ first: firstReference, second: secondReference });
  assert.deepEqual((await thread(oldThread)).desktop.configuration, oldConfiguration);
  await button("返回应用").click();
  await selectConversation(page, oldThread);
  await send("HOT_OLD_CONVERSATION_AFTER_ROTATION", "first");
  await createProjectConversation(page, "demo");
  await chooseModel();
  const newThread = await send("HOT_NEW_CONVERSATION_AFTER_ROTATION", "second");
  assert.notEqual(newThread, oldThread);
  checks.push(
    "Existing conversation uses its immutable first credential after rotation; a newly selected conversation uses the second credential",
  );

  await openSettings();
  const beforeInvalid = await identity("invalid draft before");
  const canonicalBeforeInvalid = await readFile(config, "utf8");
  const appliedBeforeInvalid = await coreRead();
  await page
    .getByRole("textbox", { name: "供应商名称", exact: true })
    .fill("Hot apply fixture invalid draft");
  await page.getByRole("textbox", { name: "Base URL", exact: true }).fill("invalid-url");
  await button("保存").click();
  await page
    .getByRole("alert")
    .filter({ hasText: /URL|地址/ })
    .waitFor();
  await until(
    async () => (await button("保存").isEnabled()) && (await button("返回应用").isEnabled()),
    "invalid save settles",
  );
  assert.equal(
    await page.getByRole("textbox", { name: "供应商名称", exact: true }).inputValue(),
    "Hot apply fixture invalid draft",
  );
  assert.equal(
    await page.getByRole("textbox", { name: "Base URL", exact: true }).inputValue(),
    "invalid-url",
  );
  assert.equal(await readFile(config, "utf8"), canonicalBeforeInvalid);
  assert.equal((await providers()).revision, second.revision);
  const appliedAfterInvalid = await coreRead();
  assert.deepEqual(appliedAfterInvalid.catalog.data, appliedBeforeInvalid.catalog.data);
  assert.deepEqual(appliedAfterInvalid.providers.data, appliedBeforeInvalid.providers.data);
  unchanged(beforeInvalid, await identity("invalid draft after"), "rejected invalid draft");
  await page.screenshot({
    path: join(scratch, "invalid-draft-retained.png"),
    animations: "disabled",
  });
  await button("取消修改").click();
  await button("放弃修改并继续").click();
  checks.push(
    "Invalid settings save retains the draft and leaves canonical configuration, applied Core catalog and all process identities intact",
  );

  const requestCount = requests.length;
  await closeGui();
  await stopOwnedService();
  await launch();
  await createProjectConversation(page, "demo");
  await until(async () => {
    if (!(await settled())) return false;
    return (await coreRead()).catalog.data.some(
      (item) => item.providerId === "fixture" && item.available,
    );
  }, "saved credential available after cold reopen");
  const reopened = await providers();
  assert.equal(reopened.revision, second.revision);
  assert.equal(reopened.pendingApply, false);
  assert.equal(reopened.credentialSources.fixture, "stored");
  assert.equal(reopened.credentialStates.fixture, "available");
  assert.equal(
    (await coreRead()).catalog.data.find((item) => item.providerId === "fixture")?.available,
    true,
  );
  await identity("cold reopen");
  assert.equal(requests.length, requestCount, "Cold reopen cannot issue or replay a model request");
  await page.screenshot({ path: join(scratch, "reopened-available.png"), animations: "disabled" });
  await createProjectConversation(page, "demo");
  await chooseModel();
  await send("HOT_EXPLICIT_SEND_AFTER_REOPEN", "second");
  checks.push(
    "Cold GUI and service reopen restores saved model availability without an implicit model request; explicit UI send uses the saved rotated credential",
  );
  assert.deepEqual(errors, []);
  passed = true;
} catch (error) {
  errors.push(error.stack ?? String(error));
  if (page && app) await captureSmokeFailure(page, scratch, error);
} finally {
  releaseHeldResponse();
  if (activeSaveOnly)
    await writeFile(join(scratch, "active-save.json"), JSON.stringify(activeSaveEvidence, null, 2));
  const cleanupErrors = [];
  try {
    await closeGui();
  } catch (error) {
    cleanupErrors.push(`GUI: ${error.message}`);
  }
  try {
    await stopOwnedService();
    for (const pid of ownedPids) await waitForProcessExit(pid);
    for (const process of guiProcesses)
      assert.notEqual(process.exitCode, null, "Every owned Electron process exits");
    const services = cli(["service", "list"]);
    const live = (services.data ?? services).filter((item) =>
      ["ready", "starting", "stopping"].includes(item.state),
    );
    assert.deepEqual(live, [], "The isolated registry contains no live Core service");
    cleanup = { desktopExited: true, coreAndRuntimeExited: true, registryLiveServices: 0 };
  } catch (error) {
    cleanupErrors.push(`Service: ${error.message}`);
  }
  if (cleanupErrors.length) {
    cleanup = { errors: cleanupErrors };
    passed = false;
  }
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  try {
    for (const [file, hash] of Object.entries(sourceHashes))
      assert.equal(
        sha(await readFile(join(gui, file))),
        hash,
        `Source changed during test: ${file}`,
      );
    for (const [name, hash] of Object.entries(coreHashes))
      assert.equal(
        sha(await readFile(join(dirname(binary), name))),
        hash,
        `Core changed during test: ${name}`,
      );
    await scanSecrets(scratch);
  } catch (error) {
    errors.push(error.message);
    passed = false;
  }
  await writeFile(join(scratch, "model-requests.json"), JSON.stringify(requests, null, 2));
  await writeFile(
    join(scratch, "manifest.json"),
    JSON.stringify(
      {
        passed,
        mode: activeSaveOnly ? "active-save" : "full",
        checks,
        errors,
        cleanup,
        binary,
        coreHashes,
        sourceHashes,
        source: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
        diffSha256: sha(execFileSync("git", ["diff", "HEAD"], { cwd: root })),
        guiProcesses: guiProcesses.map((process) => ({
          pid: process.pid,
          exitCode: process.exitCode,
        })),
        scope:
          "Real isolated source Electron, Rust Host, Core/Runtime and settings UI; local deterministic HTTP SSE model; native directory picker return fixture; no real provider credentials or remote inference",
      },
      null,
      2,
    ),
  );
}
console.log(JSON.stringify({ passed, evidence: scratch, checks, errors, cleanup }));
assert.ok(passed, "Provider hot apply E2E failed; inspect its evidence directory");
