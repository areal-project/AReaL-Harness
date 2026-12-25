import {
  createFixtureThread,
  fixtureWorkbench,
  readDesktopSnapshot,
} from "./support/desktop-fixture.mjs";
import {
  callWorkbenchCommand,
  launchWebWorkbenchBrowser,
  openProjectInWeb,
} from "./support/journey-fixture.mjs";
import { makeTempDir } from "./support/temp.mjs";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, readdir, rmdir } from "node:fs/promises";
import { trackedMkdtemp } from "./support/host-cleanup.cjs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  assertApplicationStopped,
  cleanupSyntheticHostKeychain,
  readFixtureHost,
  stopFixtureHost,
} from "./application-cleanup.mjs";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../.."),
  gui = process.env.AREAL_COLD_GUI_ROOT
    ? resolve(process.env.AREAL_COLD_GUI_ROOT)
    : process.env.AREAL_VERIFY_ROOT
      ? join(resolve(process.env.AREAL_VERIFY_ROOT), "clients/gui")
      : join(root, "clients/gui");
const binary = resolve(process.env.AREAL_CORE_BIN || join(root, "target/debug/areal"));
const scratch = await makeTempDir("areal-cold-");
const evidence = process.env.AREAL_COLD_EVIDENCE
  ? resolve(process.env.AREAL_COLD_EVIDENCE)
  : await trackedMkdtemp(join(root, ".scratch/task-catalog-cold-"));
await mkdir(evidence, { recursive: true });
const primary = join(scratch, "demo"),
  user = join(scratch, "user");
await mkdir(primary, { recursive: true });
await mkdir(user, { recursive: true });
const config = join(scratch, "config.toml");
await writeFile(
  config,
  'schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:9/v1/chat/completions"\nmodels=[{id="fixture",enabled=true}]\n',
);
const inherited = { ...process.env };
for (const key of Object.keys(inherited))
  if (/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(key) || key === "ELECTRON_RUN_AS_NODE")
    delete inherited[key];
const env = {
  ...inherited,
  HOME: user,
  AREAL_GUI_USER_DATA: join(scratch, "electron"),
  AREAL_CORE_HOME: join(scratch, "core"),
  AREAL_CORE_USER_HOME: user,
  AREAL_HARNESS_HOME: join(scratch, "config-home"),
  AREAL_HARNESS_SERVICE_HOME: join(scratch, "registry"),
  AREAL_CORE_CONFIG: config,
  AREAL_CORE_BIN: binary,
};
const irrelevantOwners = [],
  scheduledOwners = [];
const identity = {
  sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  sourceStatus: execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }),
  node: process.version,
  runtime: "headless-chromium-web-workbench",
  binary,
  sha256: createHash("sha256")
    .update(await readFile(binary))
    .digest("hex"),
  gui,
};
async function sourceHashes() {
  const result = {};
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile())
        result[path] = createHash("sha256")
          .update(await readFile(path))
          .digest("hex");
    }
  }
  for (const directory of [
    join(gui, "app/src"),
    join(gui, "app/assets"),
    join(gui, "renderer/dist"),
    join(gui, "packages"),
  ])
    await walk(directory);
  for (const file of [join(gui, "app/package.json")])
    result[file] = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  return result;
}
const sourceBefore = await sourceHashes();
const errors = [],
  cleanup = [];
let session, page, taskOwner, task, primaryId, observation, previewDetail, failure;
const startup = process.argv.includes("--startup");
const objective = startup ? "STARTUP_CATALOG_SAVED_TASK" : "COLD_PERSISTED_TASK";
let pendingActivation, taskHostProject;
function holdOriginalActivation(socket) {
  const remote = socket.connectToServer();
  socket.onMessage((message) => {
    const frame = JSON.parse(message.toString());
    if (frame.method !== "project.activate" || frame.context?.projectId !== taskHostProject) {
      remote.send(message);
      return;
    }
    assert.equal(pendingActivation, undefined, "the original explicit activation is issued once");
    pendingActivation = {
      id: frame.id,
      receivedAt: Date.now(),
      release: () => remote.send(message),
    };
  });
  remote.onMessage((message) => {
    const frame = JSON.parse(message.toString());
    if (pendingActivation && frame.id === pendingActivation.id) {
      pendingActivation.result = frame.result;
      pendingActivation.error = frame.error;
    }
    socket.send(message);
  });
}
const workspaces = new Map();
const services = () =>
  JSON.parse(
    execFileSync(binary, ["service", "list", "--json"], { env, encoding: "utf8", timeout: 20000 }),
  );
function generations(ids) {
  const records = services();
  return ids.map((id) => ({
    projectId: id,
    services: records
      .filter((row) => row.workspace === workspaces.get(id))
      .map(({ serviceId, generation, state }) => ({ serviceId, generation, state })),
  }));
}
async function rememberWorkspace(projectId) {
  const owner = await until(
    async () => (await snapshot()).projects.find((item) => item.id === projectId),
    "original native project alias",
  );
  assert.ok(owner.root.startsWith(scratch + "/"));
  workspaces.set(projectId, owner.root);
}
const ready = (projectId) =>
  services().some((row) => row.workspace === workspaces.get(projectId) && row.state === "ready");
const readTasks = (projectId) =>
  fixtureWorkbench(page, "tasks.read", { operation: "list", projectId });
async function until(fn, label) {
  const end = Date.now() + 120000;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw Error("Timeout " + label);
}
const snapshot = () => readDesktopSnapshot(page);
async function call(name, request) {
  return callWorkbenchCommand(page, name, request);
}
async function launch(persistedProjectId = null) {
  session = await launchWebWorkbenchBrowser({
    binary,
    env,
    viewport: { width: 1488, height: 1056 },
    setupPage: async (target, context) => {
      target.on("pageerror", (e) => errors.push(e.message));
      if (persistedProjectId) {
        await context.addInitScript((id) => {
          if (!localStorage.getItem("areal-gui:project")) {
            localStorage.setItem("areal-gui:project", id);
          }
        }, persistedProjectId);
      }
    },
  });
  page = session.page;
  await page
    .locator('[data-testid="areal-workbench"][data-startup-ready="true"]')
    .waitFor({ timeout: 120000 });
}
async function close() {
  if (!session) return;
  const host = await readFixtureHost(env);
  const directory = join(evidence, `quit-${host?.pid ?? "web"}-${cleanup.length}`);
  await mkdir(directory, { recursive: true });
  let receipt;
  try {
    const closing = session;
    session = null;
    await closing.close();
    if (host) {
      receipt = await stopFixtureHost(binary, env.AREAL_HARNESS_SERVICE_HOME, directory);
      assert.equal(receipt?.state, "completed");
    }
  } finally {
    await assertApplicationStopped(binary, env, host ? { hostPid: host.pid } : undefined);
  }
  cleanup.push({ hostPid: host?.pid, stopRequestId: receipt?.requestId, stopped: true });
}
try {
  await launch();
  const deleted = join(scratch, "deleted-cli");
  await mkdir(deleted);
  const cli = (...args) =>
    JSON.parse(
      execFileSync(binary, ["service", ...args, "--json"], {
        env,
        encoding: "utf8",
        timeout: 60000,
      }),
    );
  const temporary = cli("ensure", "--workspace", deleted, "--config", config);
  assert.equal(
    cli(
      "stop",
      "--instance",
      temporary.serviceId,
      "--expected-generation",
      temporary.generation,
      "--maintenance",
    ).state,
    "stopped",
  );
  await rmdir(deleted);
  await openProjectInWeb(page, primary);
  await page.getByTestId("chat-input").waitFor();
  primaryId = await page.getByTestId("areal-workbench").getAttribute("data-project-id");
  assert.ok(primaryId);
  await rememberWorkspace(primaryId);
  for (let index = 0; index < 30; index++) {
    // 准备 30 个冷启动无关项目，走底层 desktop.command 避免触发前端预热激活。
    const owner = await fixtureWorkbench(page, "desktop.command", {
      command: "projectless",
      request: { operation: "prepare", requestId: randomUUID() },
    });
    await rememberWorkspace(owner.projectId);
    irrelevantOwners.push(owner.projectId);
  }
  for (let index = 0; index < 3; index++) {
    const prepared = await fixtureWorkbench(page, "desktop.command", {
      command: "projectless",
      request: { operation: "prepare", requestId: randomUUID() },
    });
    taskOwner = prepared.projectId;
    await rememberWorkspace(taskOwner);
    await call("connect", { projectId: taskOwner });
    await until(() => ready(taskOwner), "task owner ready");
    const source = await createFixtureThread(page, taskOwner, {
      model: { providerId: "fixture", modelId: "fixture" },
    });
    await until(async () => {
      // Core 进程 ready 之后，仍须证明 Host 已安装该 owner 的调度连接。
      const result = await fixtureWorkbench(page, "manage.read", {
        operation: "taskScheduleContext",
        projectId: taskOwner,
        timeZone: "UTC",
      }).catch((error) => {
        if (!String(error.message).includes("scheduleHostUnavailable")) throw error;
        return null;
      });
      return Number.isFinite(result?.coreNow);
    }, "original scheduled owner reachable through Host");
    task = await call("manage", {
      operation: "taskCreate",
      projectId: taskOwner,
      requestId: randomUUID(),
      mode: "scheduled",
      objective: index === 2 ? objective : `${objective}_${index}`,
      sourceThreadId: source.threadId,
      interactionMode: "interactive",
      schedule: { at: Math.floor(Date.now() / 1000) + 86400 },
    });
    scheduledOwners.push(taskOwner);
  }
  await writeFile(join(evidence, "saved-task.json"), JSON.stringify(task, null, 2));
  await close();
  await launch(primaryId);
  if (startup) {
    taskHostProject = (await snapshot()).projects.find(
      (item) => item.id === taskOwner,
    )?.hostProjectId;
    assert.ok(taskHostProject, "the task alias resolves to a canonical Host project");
    await page.routeWebSocket(/\/host\/socket$/, holdOriginalActivation);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="areal-workbench"][data-startup-ready="true"]').waitFor();
  }
  await call("connect", { projectId: primaryId });
  await until(() => ready(primaryId), "primary ready");
  const allColdOwners = [...irrelevantOwners, ...scheduledOwners];
  const beforeSelection = generations(allColdOwners);
  assert.ok(
    beforeSelection.every(({ services }) => services.every((row) => row.state !== "ready")),
    "all unrelated owners are initially cold",
  );
  await page
    .getByRole("button", { name: "定时任务", exact: true })
    .evaluate((button, objective) => {
      const timing = (window.__coldTaskTiming = { clickedAt: null, visibleAt: null });
      let frame = 0;
      const check = () => {
        if (timing.clickedAt === null || timing.visibleAt !== null) return;
        const row = [...document.querySelectorAll("button[aria-label]")].find(
          (el) => el.getAttribute("aria-label") === "打开定时任务 " + objective,
        );
        if (!row || frame) return;
        frame = requestAnimationFrame(async () => {
          frame = 0;
          const box = row.getBoundingClientRect(),
            style = getComputedStyle(row);
          if (
            row.isConnected &&
            box.width > 0 &&
            box.height > 0 &&
            style.visibility !== "hidden" &&
            style.display !== "none"
          ) {
            timing.visibleAt = performance.now();
            timing.visibleWallAt = Date.now();
            timing.disabled = row.disabled;
            timing.statuses = [...document.querySelectorAll('[role="status"]')].map(
              (el) => el.getAttribute("aria-label") ?? el.textContent,
            );
            timing.rowText = row.textContent;
            observer.disconnect();
          }
        });
      };
      const observer = new MutationObserver(check);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true });
      button.addEventListener(
        "click",
        () => {
          timing.clickedAt = performance.now();
          check();
        },
        { once: true, capture: true },
      );
    }, objective);
  await page.getByRole("button", { name: "定时任务", exact: true }).click();
  const row = page.getByRole("button", { name: `打开定时任务 ${objective}`, exact: true });
  await row.waitFor({ timeout: 60000 });
  await page.waitForFunction(() => window.__coldTaskTiming.visibleAt !== null);
  observation = await page.evaluate(() => window.__coldTaskTiming);
  await writeFile(
    join(evidence, "observation.json"),
    JSON.stringify(
      { ...observation, visibleMs: observation.visibleAt - observation.clickedAt },
      null,
      2,
    ),
  );
  observation.executionReady = ready(taskOwner);
  assert.equal(observation.executionReady, false, "published row appears while owner stays cold");
  assert.equal(observation.disabled, false, "Published task row remains selectable");
  await page
    .getByRole("button", { name: "打开定时任务 " + objective + "_0", exact: true })
    .waitFor();
  await page
    .getByRole("button", { name: "打开定时任务 " + objective + "_1", exact: true })
    .waitFor();
  assert.equal(await page.getByText(/部分项目未连接|重新加载任务/).count(), 0);
  await row.evaluate((button) =>
    button.addEventListener(
      "click",
      () => {
        window.detailStart = performance.now();
      },
      { once: true, capture: true },
    ),
  );
  await row.click();
  await page.waitForFunction(() => {
    const main = document.querySelector("main.task-conversation");
    if (
      !main?.querySelector(".scheduled-task-pinned-summary") ||
      !main.querySelector(".task-resource-history") ||
      !main.querySelector('button[aria-label="任务资源"]') ||
      main.querySelector('.task-resource-history [role="status"]')
    )
      return false;
    window.detailMs = performance.now() - window.detailStart;
    return true;
  });
  previewDetail = await page.evaluate(() => ({
    text: document.querySelector("main.task-conversation").textContent,
    detailMs: window.detailMs,
  }));
  assert.ok(previewDetail.detailMs < 500, JSON.stringify(previewDetail));
  assert.equal(await page.getByText(/打开项目以更新|正在更新任务状态|重新加载任务/).count(), 0);
  assert.equal(await page.locator("main.task-conversation [role=alert]").count(), 0);
  assert.equal(ready(taskOwner), false, "opening persisted detail does not start the owner");
  await page.screenshot({ path: join(evidence, "preview-detail.png") });
  await writeFile(
    join(evidence, "preview-detail.aria.txt"),
    await page.locator("body").ariaSnapshot(),
  );
  const passive = generations(allColdOwners);
  assert.deepEqual(passive, beforeSelection, "catalog and selection never start any cold owner");
  await writeFile(join(evidence, "passive-generations.json"), JSON.stringify(passive, null, 2));
  // 启动场景另行验证外部激活挂起期间的快照；常规场景仅由用户暂停触发唤醒。
  const activating = startup ? call("connect", { projectId: taskOwner }) : undefined;
  if (!startup) {
    await page.getByRole("button", { name: "任务资源", exact: true }).click();
    await page.locator(`[data-scheduled-task-toggle="${task.id}"]`).click();
    await until(
      async () => (await readTasks(taskOwner)).data.find((row) => row.id === task.id)?.paused,
      "cold pause receipt",
    );
    await page.locator(`[data-scheduled-task-toggle="${task.id}"][aria-label="开启"]`).waitFor();
    await page.keyboard.press("Escape");
  }
  const backToList = page.getByRole("button", { name: "返回任务列表", exact: true });
  if (startup) {
    const held = await until(() => pendingActivation, "original native activation intercepted");
    if (process.env.AREAL_TASK_CATALOG_SLOW_HANDSHAKE === "1")
      await new Promise((resolve) => setTimeout(resolve, 6500));
    assert.equal(ready(taskOwner), false, "the held request has not started Core");
    assert.ok(await page.locator(`main[data-task-id="${task.id}"]`).isVisible());
    // 详情占满工作区，须在原请求仍挂起时返回列表检查缓存行。
    await backToList.click();
    assert.equal(
      await row.isVisible(),
      true,
      "persisted row remains visible during pending activation",
    );
    assert.equal(
      await page.getByRole("alert").count(),
      0,
      "the pending operation does not surface an error",
    );
    const published = await readTasks(taskOwner);
    assert.ok(
      published.owners.some(
        (owner) =>
          owner.projectId === taskOwner &&
          owner.status === "unobserved" &&
          owner.source === "published" &&
          owner.coverage?.kind === "snapshot",
      ),
    );
    assert.equal(published.data.filter((row) => row.id === task.id).length, 1);
    await writeFile(
      join(evidence, "pending-activation.json"),
      JSON.stringify(
        {
          id: held.id,
          receivedAt: held.receivedAt,
          published,
        },
        null,
        2,
      ),
    );
    held.release();
    await activating;
    await until(() => held.result || held.error, "original activation reply observed");
    assert.equal(held.error, undefined);
    assert.equal(held.result.state, "ready");
  } else {
    await backToList.click();
  }
  await until(() => ready(taskOwner), "target owner ready");
  assert.deepEqual(
    generations(allColdOwners.filter((id) => id !== taskOwner)),
    beforeSelection.filter((item) => item.projectId !== taskOwner),
    "target wake leaves unrelated owners cold",
  );
  await until(() => row.isEnabled(), "management row enabled");
  if (startup) {
    const live = await readTasks(taskOwner);
    assert.ok(
      live.owners.some(
        (owner) =>
          owner.projectId === taskOwner && owner.status === "ready" && owner.source === "live",
      ),
    );
    assert.equal(live.data.filter((row) => row.id === task.id).length, 1);
    await writeFile(join(evidence, "ready-directory.json"), JSON.stringify(live, null, 2));
    if (process.env.AREAL_TASK_CATALOG_WEB_HANDOFF === "1") {
      await writeFile(
        join(scratch, "web-handoff.json"),
        JSON.stringify({
          home: env.AREAL_HARNESS_SERVICE_HOME,
          projectId: taskOwner,
          taskId: task.id,
        }),
      );
      console.log(JSON.stringify({ webHandoff: scratch }));
      await until(
        () =>
          readFile(join(scratch, "web-done"), "utf8").then(
            () => true,
            () => false,
          ),
        "Web handoff completion",
      );
    }
  }
  if ((await row.getAttribute("aria-pressed")) !== "true") await row.click();
  const currentTask = (await readTasks(taskOwner)).data.find((value) => value.id === task.id);
  const taskMenu = page.locator(`[data-scheduled-task-menu="${task.id}"]`);
  const manageTask = async (label) => {
    if (!(await taskMenu.isVisible())) {
      await page
        .locator(`main[data-task-id="${task.id}"]`)
        .getByRole("button", { name: "任务资源", exact: true })
        .click();
    }
    await taskMenu.click();
    await page.getByRole("menuitem", { name: label, exact: true }).click();
  };
  if (currentTask.paused) {
    await manageTask("开启");
    await until(
      async () => !(await readTasks(taskOwner)).data.find((value) => value.id === task.id).paused,
      "reused task enabled before pause acceptance",
    );
  }
  await manageTask("暂停");
  const readback = await until(async () => {
    const r = await readTasks(taskOwner);
    assert.equal(r.errors.length, 0);
    const found = r.data.filter((t) => t.id === task.id);
    assert.equal(found.length, 1);
    return found[0].paused && found[0];
  }, "real pause readback");
  await writeFile(join(evidence, "paused-readback.json"), JSON.stringify(readback, null, 2));
  assert.equal(
    observation.executionReady,
    false,
    "Persisted task must be visible before owner execution ready",
  );
  assert.ok(
    [...observation.statuses, observation.rowText].some((text) =>
      /状态.*刷新|刷新.*状态|正在更新任务状态|尚未确认最新状态|上次记录|本次读取/.test(text),
    ),
    "Persisted preview explicitly identifies status refresh",
  );
  assert.deepEqual(errors, [], "No renderer errors");
} catch (e) {
  failure = e.stack;
  console.error(failure);
  if (page) {
    await page.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
    await page
      .locator("body")
      .ariaSnapshot()
      .then((tree) => writeFile(join(evidence, "failure.aria.txt"), tree))
      .catch(() => {});
  }
} finally {
  try {
    await close();
  } catch (e) {
    failure ??= e.stack;
  }
  await cleanupSyntheticHostKeychain(env.AREAL_HARNESS_SERVICE_HOME, scratch).catch(() => {});
  const sourceAfter = await sourceHashes();
  const drift = [...new Set([...Object.keys(sourceBefore), ...Object.keys(sourceAfter)])].filter(
    (path) => sourceBefore[path] !== sourceAfter[path],
  );
  if (drift.length) failure ??= "Tested source changed during run: " + drift.join(", ");
  if (
    createHash("sha256")
      .update(await readFile(binary))
      .digest("hex") !== identity.sha256
  )
    failure ??= "Core binary changed during acceptance";
  await writeFile(
    join(evidence, "manifest.json"),
    JSON.stringify(
      {
        passed: !failure,
        startup,
        identity,
        sourceBefore,
        sourceAfter,
        scratch,
        taskOwner,
        irrelevantOwners,
        scheduledOwners,
        taskId: task?.id,
        observation,
        previewDetail,
        visibleMs: observation && observation.visibleAt - observation.clickedAt,
        cleanup,
        errors,
        drift,
        failure,
        boundary:
          "Real persisted future Task via zero-Electron Chromium Web workbench and real Host/Core setup, no startup delay, actual browser click through visible rAF. Read-only owner status is observed through the isolated Rust service inventory. Primary connected; scheduled owner cold. Physical input, real provider, installed package and OS cache eviction are not covered.",
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      evidence,
      scratch,
      visibleMs: observation && observation.visibleAt - observation.clickedAt,
      cleanup,
      errors,
      drift,
      failure,
    }),
  );
  if (failure) process.exitCode = 1;
}
