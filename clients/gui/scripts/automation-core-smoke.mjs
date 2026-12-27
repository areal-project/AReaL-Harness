import { testBrowserArgs } from "./support/test-browser-args.mts";
import { readCoreThread as observeThread } from "./support/core-observation.mjs";
import { prepareTaskBenchmark } from "./browser-task-benchmark-driver.mjs";
import {
  chooseFixtureProject,
  desktopBridge,
  until as waitFor,
} from "./support/desktop-fixture.mjs";
import { makeTempDir } from "./support/temp.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { captureSmokeFailure } from "./smoke-navigation.mjs";
import {
  readFixtureHost,
  settleFixtureHostAfterQuit,
  closeRecordedSmokeApplication,
} from "./application-cleanup.mjs";
import { checkBrowserStartup } from "./browser-startup.mjs";
const options = { suite: "browser" };
for (let index = 2; index < process.argv.length; index++) {
  const flag = process.argv[index];
  if (flag === "--benchmark") options.benchmark = true;
  else if (flag === "--ecosystem") options.ecosystem = true;
  else if (["--suite", "--task-benchmark-config", "--app-root"].includes(flag)) {
    assert.ok(
      process.argv[index + 1] && !process.argv[index + 1].startsWith("--"),
      `${flag} needs a value`,
    );
    options[
      {
        "--suite": "suite",
        "--app-root": "appRoot",
        "--task-benchmark-config": "taskConfig",
      }[flag]
    ] = process.argv[++index];
  } else throw Error(`Unknown flag ${flag}`);
}
assert.ok(options.suite === "browser", "--suite must be browser");
if (options.benchmark) {
  assert.equal(options.suite, "browser", "--benchmark requires --suite browser");
  assert.ok(!options.ecosystem, "--benchmark measures the fixed non-ecosystem browser suite");
}
if (options.ecosystem) {
  assert.notEqual(options.suite, "all", "--ecosystem requires one explicit --suite");
  assert.ok(process.env.AREAL_CORE_BIN, "--ecosystem requires an explicit AREAL_CORE_BIN");
}

if (!options.taskConfig) {
  const { runAudits } = await import("./browser-command-audit.mjs");
  const start = performance.now();
  runAudits();
  console.log(
    JSON.stringify({ suite: options.suite, commands: 47, elapsedMs: performance.now() - start }),
  );
  process.exit(0);
}
const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(gui, "../..");
assert.ok(!options.appRoot || isAbsolute(options.appRoot), "--app-root must be absolute");
assert.ok(!options.appRoot || options.taskConfig, "--app-root requires a task configuration");
const productGUI = options.appRoot ? dirname(options.appRoot) : gui;
const require = createRequire(join(gui, "app/package.json"));
const { _electron: electron } = require("playwright-core");
const binary = process.env.AREAL_CORE_BIN || join(root, ".local/dev-bin/areal");
assert.ok(isAbsolute(binary), "AREAL_CORE_BIN must be absolute");
const scratch = await makeTempDir("areal-automation-core-");
const workspace = join(scratch, "workspace"),
  userHome = join(scratch, "user");
await mkdir(workspace);
const taskBenchmark = options.taskConfig
  ? await prepareTaskBenchmark(options.taskConfig, workspace)
  : null;
if (taskBenchmark) assert.equal(options.suite, "browser");
await mkdir(join(userHome, ".areal"), { recursive: true });
execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "ignore" });
execFileSync(
  "git",
  [
    "-c",
    "user.name=Smoke",
    "-c",
    "user.email=smoke@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  ],
  { cwd: workspace, stdio: "ignore" },
);
const startedAt = new Date().toISOString();
const checks = [],
  errors = [],
  gaps = [],
  events = { histories: {}, media: [], modelCalls: [], cleanup: {} };
let app, page, projectId, threadId;
const model = createServer(async (request, response) => {
  if (taskBenchmark)
    return taskBenchmark.fixtureModel(request, response).catch((error) => {
      const failure = taskBenchmark.recordFixtureError(error);
      errors.push(failure);
      console.error(`Task model fixture failed: ${failure.stack ?? failure.message}`);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
if (taskBenchmark)
  await writeFile(
    join(userHome, ".areal/config.toml"),
    taskBenchmark.configText(`http://127.0.0.1:${model.address().port}/v1/chat/completions`),
  );
const deployment = join(scratch, "desktop.json");
await writeFile(
  deployment,
  JSON.stringify({
    profiles: [
      {
        id: "fixture",
        revision: "v1",
        displayName: "Fixture",
        instructions: taskBenchmark
          ? "Complete the user task within its stated scope using the browser. Stop when asked."
          : "Use the requested tool and report the result.",
        allowPluginSkills: options.ecosystem === true,
      },
    ],
  }),
);
const env = {
  ...process.env,
  AREAL_GUI_USER_DATA: join(scratch, "electron"),
  AREAL_CORE_HOME: join(scratch, "core"),
  AREAL_CORE_USER_HOME: userHome,
  AREAL_CORE_CONFIG: join(userHome, ".areal/config.toml"),
  AREAL_HARNESS_SERVICE_HOME: join(scratch, "registry"),
  AREAL_CORE_DESKTOP_CONFIG: deployment,
  AREAL_CORE_BIN: binary,
  ...(taskBenchmark
    ? {
        HOME: userHome,
        USERPROFILE: userHome,
        XDG_CONFIG_HOME: join(userHome, ".config"),
        XDG_CACHE_HOME: join(userHome, ".cache"),
      }
    : {}),
};
for (const key of ["AREAL_CORE_WORKSPACE", "AREAL_HARNESS_HOME", "AREAL_HARNESS_CONFIG"])
  delete env[key];
const sha = (value) => createHash("sha256").update(value).digest("hex");
const until = (read, label, timeout = 60000) => waitFor(read, label, { timeout });
const { state, call: command } = desktopBridge(() => page);
async function readCoreThread(id = threadId) {
  const owner = (await state()).projects.find((item) => item.id === projectId);
  assert.ok(owner, "original automation project is available");
  return observeThread({ binary, env, gui, workspace, project: owner, threadId: id });
}
async function launch() {
  app = await electron.launch({
    executablePath: process.env.AREAL_ELECTRON_EXECUTABLE || require("electron"),
    args: testBrowserArgs([join(productGUI, "app")]),
    env,
    timeout: 120000,
  });
  if (taskBenchmark) {
    await writeFile(
      join(scratch, "task-launch.json"),
      JSON.stringify(
        {
          scratch,
          workspace,
          userHome,
          launcherPID: process.pid,
          electronPID: app.process().pid,
          appRoot: options.appRoot ?? join(gui, "app"),
          appPath: join(productGUI, "app"),
          binary,
          electronExecutable: process.env.AREAL_ELECTRON_EXECUTABLE || require("electron"),
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(dirname(taskBenchmark.configuration.resultPath), "launch.json"),
      await readFile(join(scratch, "task-launch.json")),
    );
  }
  app
    .process()
    .stderr.on(
      "data",
      (chunk) => void writeFile(join(scratch, "electron.stderr.log"), chunk, { flag: "a" }),
    );
  page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  events.driverDialogs = [];
  app
    .context()
    .on("page", (target) =>
      target.on("dialog", (dialog) =>
        events.driverDialogs.push({ type: dialog.type(), message: dialog.message() }),
      ),
    );
  page.on("pageerror", (error) => errors.push(error.message));
  await page.getByTestId("areal-workbench").waitFor({ timeout: 120000 });
  await until(async () => (await state()).connection?.state === "ready", "desktop service ready");
  events.startup = await checkBrowserStartup(app, { binary, userHome, scratch });

  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, workspace);
  assert.deepEqual(
    await page.evaluate(() =>
      ["preview", "onPreviewEvent", "browserData"].filter((key) => key in window.arealDesktop),
    ),
    [],
  );
  await chooseFixtureProject(page);
  const owner = await until(
    async () =>
      (await state()).projects.find((item) => item.root === workspace && item.state?.connected),
    "isolated project ready",
  );
  projectId = owner.id;
}
let passed = false;
console.log(`Automation Core evidence ${scratch}`);
try {
  await launch();
  if (taskBenchmark) {
    events.taskBenchmark = await taskBenchmark.run({
      app,
      page,
      command,
      readCoreThread,
      projectId,
      setThread: (id) => {
        threadId = id;
      },
      scratch,
    });
  }
  passed = taskBenchmark
    ? !["blocked", "timeout", "unknown"].includes(events.taskBenchmark?.status)
    : true;
} catch (error) {
  errors.push({ code: error.code ?? "ACCEPTANCE_FAILED", message: error.stack ?? String(error) });
  if (page) await captureSmokeFailure(page, scratch, error);
  process.exitCode = 1;
} finally {
  const host = await readFixtureHost(env);
  const pid = app?.process().pid;
  if (app) {
    try {
      await app.evaluate(({ dialog }) => {
        const original = dialog.showMessageBox;
        dialog.showMessageBox = async (...args) => {
          const options = args.at(-1);
          return options?.type === "question" && /退出|关闭/.test(options.message ?? "")
            ? { response: 1, checkboxChecked: false }
            : original(...args);
        };
      });
      await closeRecordedSmokeApplication(app);
      events.cleanup.electronStopped = true;
    } catch (error) {
      errors.push(`Electron cleanup ${error.message}`);
    }
  }
  try {
    events.cleanup.hostStop = await settleFixtureHostAfterQuit(binary, env, scratch, { host, pid });
    events.cleanup.applicationStopped = true;
  } catch (error) {
    errors.push(`Application cleanup ${error.message}`);
  }
  model.closeAllConnections();
  await new Promise((resolve) => model.close(resolve));
  passed = passed && errors.length === 0;
  if (!passed) process.exitCode ||= 1;
  const files = [
    "scripts/automation-core-smoke.mjs",
    "../../packages/browser-automation/dist/host-tool.cjs",
    "../../packages/browser-automation/dist/modeBWorker.cjs",
    "renderer/dist/index.html",
    "../../packages/browser-automation/dist/index.cjs",
    "pnpm-lock.yaml",
  ];
  const hashes = Object.fromEntries(
    await Promise.all(
      files.map(async (file) => [
        file,
        await readFile(join(gui, file)).then(sha, (error) => `unavailable ${error.code}`),
      ]),
    ),
  );
  const manifest = {
    passed,
    options,
    startedAt,
    endedAt: new Date().toISOString(),
    checks,
    errors,
    gaps,
    events,
    sourceHead: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    diffSHA256: sha(execFileSync("git", ["diff", "HEAD"], { cwd: root })),
    hashes,
    coreBinary: binary,
    coreBinarySHA256: await readFile(binary).then(sha, (error) => `unavailable ${error.code}`),
    scope: "Isolated Electron workspace with Host browser receipts and Core tool history.",
  };
  if (taskBenchmark) await taskBenchmark.finish(scratch, events, errors);
  await writeFile(join(scratch, "run-manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ passed, evidence: scratch, checks, errors, gaps }));
}
