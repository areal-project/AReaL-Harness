import { testBrowserArgs } from "./support/test-browser-args.mts";
import { hostCommandResult } from "./support/host-command-test-helper.mts";
import { readHostSnapshot } from "./support/host-observation.mts";
import { chooseFixtureProject, libraryCommand } from "./support/desktop-fixture.mjs";
import { makeTempDir } from "./support/temp.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { applicationFixture } from "./application-fixture.mjs";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(gui, "../..");
const require = createRequire(join(gui, "app/package.json"));
const { _electron: electron } = require("playwright-core");
const scratch = await makeTempDir("areal-architecture-");
const workspace = join(scratch, "workspace");
await mkdir(workspace);
const developmentHome = join(
  scratch,
  "user",
  ".areal-dev",
  createHash("sha256").update(join(scratch, "electron")).digest("hex").slice(0, 12),
);
await mkdir(developmentHome, { recursive: true });
const server = createServer((request, response) => {
  response.setHeader("Content-Type", "text/html");
  response.end("<html><body><h1>ARCHITECTURE_PREVIEW</h1></body></html>");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/preview`;
const config = join(developmentHome, "config.toml");
await writeFile(
  config,
  `schema_version=1\n[model]\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${server.address().port}/v1/chat/completions"\n`,
);
const deployment = join(scratch, "desktop.json");
await writeFile(
  deployment,
  JSON.stringify({
    profiles: [
      { id: "fixture", revision: "v1", displayName: "Fixture", instructions: "Complete the task" },
    ],
  }),
);
const env = {
  ...process.env,
  AREAL_CORE_BIN: process.env.AREAL_CORE_BIN || resolve(gui, "../../target/debug/areal"),
  AREAL_CORE_HOME: join(scratch, "core"),
  AREAL_HARNESS_SERVICE_HOME: join(scratch, "registry"),
  AREAL_CORE_USER_HOME: join(scratch, "user"),
  AREAL_GUI_USER_DATA: join(scratch, "electron"),
  AREAL_CORE_DESKTOP_CONFIG: deployment,
};
delete env.AREAL_CORE_WORKSPACE;
delete env.AREAL_CORE_CONFIG;
delete env.AREAL_HARNESS_CONFIG;
delete env.AREAL_HARNESS_HOME;
delete env.ELECTRON_RUN_AS_NODE;
const application = await applicationFixture(gui, join(scratch, "app"));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const sourcePaths = [
  "../../core/host/src/browser_service/mod.rs",
  "app/src/core/main.cjs",
  "app/src/core/native-parent.ts",
  "app/src/core/service-client.cjs",
  "../../core/host/src/workbench_frontend.rs",
  "scripts/architecture-smoke.mjs",
  "scripts/application-fixture.mjs",
  "renderer/dist/index.html",
];
for (const name of await readdir(join(gui, "renderer/dist/assets")))
  if (/\.(js|css)$/.test(name)) sourcePaths.push(`renderer/dist/assets/${name}`);
const sourceHashes = Object.fromEntries(
  await Promise.all(sourcePaths.map(async (path) => [path, hash(await readFile(join(gui, path)))])),
);
const source = {
  commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  diffHash: hash(execFileSync("git", ["diff", "HEAD"], { cwd: root, maxBuffer: 16 * 1024 * 1024 })),
  sourceHashes,
  binary: env.AREAL_CORE_BIN,
  binaryHash: hash(await readFile(env.AREAL_CORE_BIN)),
  node: process.version,
  electron: require("electron/package.json").version,
  cwd: root,
};
let app,
  page,
  processHandle,
  passed = false;
const checks = [],
  errors = [],
  ownedPids = new Set(),
  cleanup = [],
  residency = [];
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
};
const recordProcesses = async () => {
  const host = JSON.parse(
    await readFile(join(scratch, "registry/host/auth-binding.json"), "utf8"),
  ).identity;
  const services = await Promise.all(
    (await readdir(join(scratch, "registry/services"))).map(async (name) =>
      JSON.parse(await readFile(join(scratch, "registry/services", name, "service.json"), "utf8")),
    ),
  );
  for (const pid of [
    processHandle.pid,
    host.pid,
    ...services.flatMap((service) => [service.hostPid, service.corePid]),
  ]) {
    assert.ok(Number.isSafeInteger(pid) && alive(pid), `owned process ${pid} is alive`);
    ownedPids.add(pid);
  }
  return {
    mainPid: processHandle.pid,
    hostPid: host.pid,
    services: services.map(({ hostPid, corePid }) => ({ hostPid, corePid })),
  };
};
let processIdentity;
async function until(predicate, label) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timeout: ${label}`);
}
const raw = (name, params) => hostCommandResult(page, name, params);
async function call(name, params) {
  const result = await raw(name, params);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
}
const natives = () =>
  app.evaluate(
    ({ webContents }, prefix) =>
      webContents
        .getAllWebContents()
        .filter((content) => content.getURL().startsWith(prefix))
        .map((content) => ({ id: content.id, url: content.getURL() })),
    url,
  );
try {
  console.log("Architecture evidence:", scratch);
  app = await electron.launch({
    executablePath: require("electron"),
    args: testBrowserArgs([application.path]),
    env,
  });
  processHandle = app.process();
  ownedPids.add(processHandle.pid);
  page = await app.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.locator("[data-testid=areal-workbench]").waitFor({ timeout: 120000 });
  await until(
    async () => (await readHostSnapshot(page)).connection?.state === "ready",
    "background Core ready",
  );
  const providers = await call("providers", { operation: "list" });
  assert.equal(
    providers.path,
    config,
    "real desktop IPC reads the default user Core configuration",
  );
  assert.equal(providers.data[0].id, "fixture");
  await assert.rejects(() => readFile(join(scratch, "registry", "config.toml")), {
    code: "ENOENT",
  });
  checks.push(
    "real Electron IPC reads the checkout-specific Core provider catalog without a config override",
  );
  await app.evaluate(
    ({ dialog }, { path }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      const showMessageBox = dialog.showMessageBox.bind(dialog);
      dialog.showMessageBox = async (...args) => {
        const options = args.at(-1);
        const buttons = JSON.stringify(options.buttons);
        const archive =
          options.message === "归档此会话？" && buttons === JSON.stringify(["取消", "归档会话"]);
        const stop =
          options.message === "停止共享后台服务？" &&
          buttons === JSON.stringify(["取消", "停止后台服务"]);
        return archive || stop ? { response: 1 } : showMessageBox(...args);
      };
    },
    { path: workspace },
  );
  const projectId = await chooseFixtureProject(page);
  const create = () => call("create", { projectId, profile: { id: "fixture", revision: "v1" } });
  const { threadId } = await create();
  for (const [name, params] of [
    ["not-a-command", {}],
    ["open", []],
    ["configure", { projectId, threadId, model: { providerId: "fixture" } }],
  ]) {
    const result = await raw(name, params);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "INVALID_DESKTOP_REQUEST");
  }
  const coreError = await raw("open", { projectId, threadId: "missing-thread" });
  assert.equal(coreError.ok, false);
  assert.equal(coreError.error.code, "CORE_UNAVAILABLE");
  await call("configure", { projectId, threadId, parameters: {} });
  processIdentity = await recordProcesses();
  checks.push(
    "real IPC rejects malformed capability requests and preserves the Host rejection code",
  );
  assert.deepEqual(
    await page.evaluate(() =>
      ["preview", "onPreviewEvent", "browserData"].filter((name) => name in window.arealDesktop),
    ),
    [],
  );
  await until(
    async () =>
      (await readHostSnapshot(page)).projects.find((p) => p.id === projectId)?.core
        ?.serviceGeneration,
    "Project service generation",
  );
  await until(async () => (await natives()).length === 0, "Host browser pages never enter Main");
  checks.push("Desktop bridge exposes no target-page APIs or embedded pages");
  await libraryCommand(page, { operation: "hideProject", projectId, hidden: true });
  await until(
    async () => (await readHostSnapshot(page)).library.projects[projectId]?.hidden,
    "hidden project snapshot",
  );
  assert.deepEqual(await natives(), [], "hidden project leaves no Main browser pages");
  assert.deepEqual(errors, []);
  passed = true;
} catch (error) {
  errors.push(error.stack);
  throw error;
} finally {
  if (app) {
    await recordProcesses().catch((error) =>
      errors.push(`cleanup process discovery: ${error.stack}`),
    );
    await app.close().catch((error) => errors.push(`cleanup Main close: ${error.stack}`));
  }
  await application
    .close()
    .catch((error) => errors.push(`cleanup application owner: ${error.stack}`));
  await until(
    () => [...ownedPids].every((pid) => !alive(pid)),
    "owned Main/Desktop/host/Core exit",
  ).catch((error) => errors.push(`cleanup process exit: ${error.stack}`));
  for (const pid of ownedPids) cleanup.push({ pid, exited: !alive(pid) });
  await new Promise((resolve) => server.close(resolve));
  for (const [path, value] of Object.entries(sourceHashes))
    if (hash(await readFile(join(gui, path))) !== value)
      errors.push(`source changed during test: ${path}`);
  if (hash(await readFile(env.AREAL_CORE_BIN)) !== source.binaryHash)
    errors.push("Core binary changed during test");
  passed = passed && errors.length === 0;
  await writeFile(
    join(scratch, "manifest.json"),
    JSON.stringify(
      {
        passed,
        checks,
        errors,
        source,
        processIdentity,
        cleanup,
        residency,
        scope:
          "isolated source Electron/Main/Desktop/Core capability and native resource integration; deterministic local page; native consent responses injected; no provider, Runtime tool, or installed-package acceptance",
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ passed, evidence: scratch, checks, errors }));
  if (!passed) process.exitCode = 1;
}
