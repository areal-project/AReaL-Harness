import { storedThreadReader } from "./support/smoke-projects.mts";
import { evaluateFrames } from "./support/frame-wait.mjs";
import { migrationSelection, runMigration } from "./migration-scenarios.mjs";
import { checkBrowserPreflight, formatBrowserPreflight } from "./browser-preflight.mjs";
import { testBrowserArgs } from "./support/test-browser-args.mts";
import { hostCommandResult } from "./support/host-command-test-helper.mts";
import { makeTempDir } from "./support/temp.mjs";
import { createFixtureThread, readDesktopSnapshot, until } from "./support/desktop-fixture.mjs";
import { prepareRecording } from "./prepare-recording.mjs";
import {
  cleanupSyntheticHostKeychain,
  closeSmokeApplication,
  readFixtureHost,
} from "./application-cleanup.mjs";
import { withSmokeDeadline } from "./smoke-deadline.mjs";
import assert from "node:assert/strict";
import { readCoreThread } from "./support/core-observation.mjs";
import { sendReady } from "./support/journey-fixture.mjs";

import { createRequire } from "node:module";
import { mkdir, readdir, writeFile, readFile } from "node:fs/promises";
import { existsSync, watch } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { connect as connectCore } from "../../../scripts/core-ws-client.mjs";
const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(gui, "../..");
const selection = migrationSelection(
  process.argv.slice(2),
  process.env.AREAL_GUI_RESOURCE_SMOKE_ONLY,
);
const started = performance.now();
const timings = [];
function mark(stage, since) {
  const now = performance.now();
  const elapsedMs = Math.round(now - since);
  timings.push({ stage, elapsedMs, totalMs: Math.round(now - started) });
  console.error(`[electron-smoke] ${stage} ${elapsedMs}ms`);
}
// 已打包入口使用包内 Core 和浏览器，不能用源码目录的指纹替代。
if (!process.env.AREAL_GUI_EXECUTABLE) {
  const preflight = await checkBrowserPreflight({ root, mode: "electron" });
  mark("preflight", started);
  if (!preflight.passed) throw new Error(formatBrowserPreflight(preflight));
}
const desktop = join(gui, "app");
const require = createRequire(join(desktop, "package.json"));
const { _electron: electron } = require("playwright-core");
const { HostClient } = require("@areal/client/node");
const { executeCore } = require(join(gui, "scripts/support/core-process-fixture.cjs"));
const packagedResources = process.env.AREAL_GUI_EXECUTABLE
  ? resolve(dirname(process.env.AREAL_GUI_EXECUTABLE), "../Resources")
  : undefined;
const binary = packagedResources
  ? join(packagedResources, "areal-core/bin/areal")
  : process.env.AREAL_CORE_BIN || join(root, "target/debug/areal");
assert.ok(binary, "AREAL_CORE_BIN must point to the actual built Core");
const binarySha256AtStart = createHash("sha256")
  .update(await readFile(binary))
  .digest("hex");
const scratch = await makeTempDir("areal-gui-");
const workspace = join(scratch, "workspace");
await mkdir(workspace);
await mkdir(join(scratch, "user-home"));
execFileSync("git", ["init", "-b", "main"], {
  cwd: workspace,
  stdio: "ignore",
});
await writeFile(join(workspace, "hello.ts"), 'export const hello = "world";\n');
execFileSync("git", ["add", "."], { cwd: workspace });
execFileSync(
  "git",
  ["-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid", "commit", "-m", "fixture"],
  { cwd: workspace, stdio: "ignore" },
);
await writeFile(join(workspace, "hello.ts"), 'export const hello = "AReaL";\n');
const skill = join(scratch, "skill");
await mkdir(skill);
await writeFile(
  join(skill, "SKILL.md"),
  "---\nname: fixture-skill\ndescription: Deterministic test skill\n---\nExplain the fixture project.\n",
);
const terminalMode = process.argv.includes("--terminal-rust");
const deployment = join(scratch, "desktop.json");
await writeFile(
  deployment,
  JSON.stringify({
    skills: [{ id: "fixture-skill", revision: "v1", root: skill }],
    profiles: [
      {
        id: "standard",
        revision: "v1",
        displayName: "标准",
        instructions: "Complete the task",
        allowThreadProcesses: true,
        allowConnectionProcesses: true,
        approvalTools: ["fs_create"],
        skills: [{ id: "fixture-skill", revision: "v1" }],
      },
    ],
  }),
);
const conversationStage2 = process.argv.includes("--conversation-stage2");
const conversationProduction = process.argv.includes("--conversation-production");
const settingsMode = process.argv.includes("--settings-stage1");
const desktopSettingsMode = process.argv.includes("--desktop-settings");
const i18nMode = process.argv.includes("--settings-i18n");
const nativeI18nMode = process.argv.includes("--native-dialog-i18n");
if (terminalMode && process.platform === "darwin")
  assert.equal(process.env.AREAL_TEST_HOST_KEYCHAIN, "1");
const hostMode = process.argv.includes("--conversation-host");
const motionMode = hostMode || process.argv.includes("--conversation-motion");
const journeyMode =
  desktopSettingsMode ||
  conversationProduction ||
  nativeI18nMode ||
  i18nMode ||
  conversationStage2 ||
  settingsMode ||
  motionMode ||
  process.argv.includes("--conversation-journey");
const journey = desktopSettingsMode
  ? (await import("./desktop-settings-smoke.mjs")).desktopSettingsSmoke(scratch, workspace)
  : nativeI18nMode
    ? (await import("./native-dialog-i18n.mjs")).nativeDialogI18n(scratch)
    : i18nMode
      ? (await import("./settings-i18n.mjs")).settingsI18n(scratch)
      : settingsMode
        ? (await import("./settings-stage1.mjs")).settingsStage1(scratch)
        : hostMode
          ? (await import("./conversation-host.mjs")).conversationHost(scratch, workspace)
          : journeyMode
            ? (await import("./conversation-journey.mjs")).conversationJourney(scratch, workspace, {
                motion: motionMode,
                stage2: conversationStage2,
                production: conversationProduction,
              })
            : null;
const received = [];
let finishBackground, finishAgentParent, stopBrowser;
const previewLoads = [];
const server = createServer(async (req, res) => {
  if (req.url.startsWith("/preview/loaded/")) {
    previewLoads.push(req.url);
    res.writeHead(204).end();
    return;
  }
  if (req.url.startsWith("/preview")) {
    res.setHeader("Content-Type", "text/html");
    res.end(
      '<html><body style="font:20px system-ui;background:#edf5f1;padding:48px"><h1>Project preview</h1><script>fetch("/preview/loaded/"+typeof window.arealDesktop)</script><p>AReaL local workspace</p><a href="/preview?next">Next page</a><button onclick="this.textContent=\'Preview clicked\'">Try preview</button></body></html>',
    );
    return;
  }
  // Chromium 恢复页面时可能单独请求站点图标，不属于模型请求。
  if (req.method === "GET" && req.url === "/favicon.ico") {
    res.writeHead(204).end();
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  received.push(body);
  if (body.stream === false) {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
    return;
  }
  const msgs = body.messages ?? [],
    last = msgs.findLastIndex(
      (m) =>
        m.role === "user" &&
        (!journey ||
          typeof m.content !== "string" ||
          !m.content.startsWith("AReaL runtime context (not a user request):")),
    ),
    content = msgs[last]?.content;
  const text =
    typeof content === "string" ? content : (content ?? []).map((x) => x.text ?? "").join("");
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (delta, finish_reason = null) =>
    res.write(
      `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  try {
    if (journey?.model(text, msgs, send, res)) return;
  } catch (error) {
    errors.push(error.stack);
    res.end("data: [DONE]\n\n");
    return;
  }
  if (text.includes("后台持续执行")) {
    send({ content: "后台开始。" });
    finishBackground = () => {
      send({ content: "后台完成。" });
      send({}, "stop");
      res.end("data: [DONE]\n\n");
    };
    return;
  }
  if (text.includes("启动子任务") && msgs.slice(last + 1).some((m) => m.role === "tool")) {
    send({ content: "父任务继续处理，子任务运行中。" });
    finishAgentParent = () => {
      send({ content: "父任务已完成。" });
      send({}, "stop");
      res.end("data: [DONE]\n\n");
    };
    return;
  }
  if (
    (text.includes("子任务完成") || text === "检查当前项目") &&
    !msgs.slice(last + 1).some((m) => m.role === "tool")
  ) {
    send({
      tool_calls: [
        {
          index: 0,
          id: "child-read",
          type: "function",
          function: {
            name: "fs_read",
            arguments: JSON.stringify({ path: "workspace://repo/hello.ts" }),
          },
        },
      ],
    });
    send({}, "tool_calls");
    res.end("data: [DONE]\n\n");
    return;
  }
  if (text.includes("等待停止")) {
    send({ content: "正在运行，等待下一步指令。" });
    return;
  }
  const marker = "Current authoritative goal: ";
  const context = msgs.findLast((m) => typeof m.content === "string" && m.content.includes(marker));
  const view = context && JSON.parse(context.content.split(marker).at(-1));
  if (view?.goal?.objective === "检查当前项目" && view.goal.report?.status !== "complete") {
    const args = {
      expectedRevision: view.revision,
      status: "complete",
      summary: "检查完成",
      evidence: ["定时调用已到达"],
      remaining: [],
    };
    const fn = { name: "goal_update", arguments: JSON.stringify(args) };
    send({ tool_calls: [{ index: 0, id: randomUUID(), type: "function", function: fn }] });
    send({}, "tool_calls");
  } else if (text.includes("审批写入") && !msgs.slice(last + 1).some((m) => m.role === "tool")) {
    send({
      tool_calls: [
        {
          index: 0,
          id: "write",
          type: "function",
          function: {
            name: "fs_create",
            arguments: JSON.stringify({
              path: "approved.txt",
              text: "approved once",
            }),
          },
        },
      ],
    });
    send({}, "tool_calls");
  } else if (text.includes("需要问答") && !msgs.slice(last + 1).some((m) => m.role === "tool")) {
    send({
      tool_calls: [
        {
          index: 0,
          id: "question",
          type: "function",
          function: {
            name: "ask_user_question",
            arguments: JSON.stringify({
              questions: [
                {
                  id: "choice",
                  title: "选择实现方式",
                  options: ["最小修改", "重构"],
                  allowFreeText: false,
                },
              ],
            }),
          },
        },
      ],
    });
    send({}, "tool_calls");
  } else if (text.includes("启动子任务") && !msgs.slice(last + 1).some((m) => m.role === "tool")) {
    send({
      tool_calls: ["子任务完成", "子任务等待停止", "子任务完成 · 检查参考来源"].map(
        (prompt, index) => ({
          index,
          id: `child-${index}`,
          type: "function",
          function: {
            name: "agent_spawn",
            arguments: JSON.stringify({ prompt, intent: "inspect", delivery: "report" }),
          },
        }),
      ),
    });
    send({}, "tool_calls");
  } else {
    send({
      content:
        "已完成工作区检查。\n\n- 文件已读取\n- 下一步可以查看改动\n\n```ts\nconst ready = true;\n```",
    });
    send({}, "stop");
  }
  res.write(
    `data: ${JSON.stringify({ id: "fixture", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const endpoint = `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
  previewUrl = `http://127.0.0.1:${server.address().port}/preview`;
const config = join(scratch, "config.toml");
await writeFile(
  config,
  `schema_version=1\n[model]\n${desktopSettingsMode ? "catalog_version=1\n" : ""}provider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint=${JSON.stringify(endpoint)}\n` +
    (desktopSettingsMode ? 'models=[{id="fixture",enabled=true}]\n' : ""),
);
// 本地 SSE fixture 必须直连；保留宿主已有排除项并同步两种大小写。
const noProxy = [
  ...new Set(
    [process.env.NO_PROXY, process.env.no_proxy, "127.0.0.1,localhost,::1"]
      .filter(Boolean)
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean),
  ),
].join(",");
const env = {
  ...process.env,
  NO_PROXY: noProxy,
  no_proxy: noProxy,
  AREAL_GUI: "workbench",
  AREAL_BACKEND: "areal",
  AREAL_CORE_BIN: binary,
  AREAL_CORE_HOME: join(scratch, "core"),
  AREAL_CORE_USER_HOME: join(scratch, "user-home"),
  AREAL_HARNESS_HOME: join(scratch, "runtime"),
  AREAL_CORE_CONFIG: config,
  AREAL_CORE_DESKTOP_CONFIG: deployment,
  AREAL_GUI_USER_DATA: join(scratch, "electron"),
  AREAL_HARNESS_SERVICE_HOME: join(scratch, "services"),
};
delete env.AREAL_CORE_WORKSPACE;
if (desktopSettingsMode) delete env.AREAL_CORE_DESKTOP_CONFIG;
if (terminalMode) delete env.AREAL_HARNESS_HOME;
if (process.env.AREAL_GUI_EXECUTABLE) delete env.AREAL_CORE_BIN;
let app,
  page,
  passed = false,
  failure = null;
let terminalHostIdentity, terminalObserver, terminalHostClient;
const terminalElectronPids = [];
const terminalHostPids = [];
const errors = [],
  frames = [],
  checks = [];
const button = (name) => page.getByRole("button", { name, exact: true });
const state = () => readDesktopSnapshot(page);
const project = (snapshot) => snapshot.projects.find((p) => p.root === workspace && !p.projectless);
async function call(name, params) {
  if (name === "create") {
    const { projectId, ...rest } = params;
    return createFixtureThread(page, projectId, rest);
  }
  const result = await hostCommandResult(page, name, params);
  if (!result.ok)
    throw Object.assign(new Error(result.error.message), terminalMode ? result.error : {});
  return result.value;
}
// Return the observed desktop snapshot, never the predicate's value.
async function waitForSnapshot(predicate, label) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const s = await state();
    if (await predicate(s)) return s;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw Error("Timeout: " + label);
}
async function waitForSnapshotAfterQuit(
  predicate,
  label = "original terminal Runtime cleanup after GUI quit",
) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error(`Timeout: ${label}`);
}
// 服务检查与清理使用产品原生启动入口，避免 Node 直接执行本地 Mach-O 被系统拒绝。
const services = async () =>
  JSON.parse(
    (
      await executeCore(binary, ["service", "list", "--json"], {
        env: terminalMode ? { ...env, AREAL_HARNESS_HOME: env.AREAL_HARNESS_SERVICE_HOME } : env,
        timeout: 20000,
      })
    ).stdout,
  );
async function waitForApplicationStop(records) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const current = await services();
    const settled = records.every((original) => {
      const record = current.find((value) => value.serviceId === original.serviceId);
      return (
        record?.generation === original.generation &&
        record.state === "stopped" &&
        [original.hostPid, original.corePid]
          .filter((pid) => Number.isSafeInteger(pid) && pid > 1)
          .every((pid) => {
            try {
              process.kill(pid, 0);
              return false;
            } catch (error) {
              if (error.code === "ESRCH") return true;
              throw error;
            }
          })
      );
    });
    if (settled) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Application exit did not stop its original service generations and processes");
}
async function withHost(read) {
  const host = new HostClient();
  try {
    await host.connect(env.AREAL_HARNESS_SERVICE_HOME);
    return await read(host);
  } finally {
    host.close();
  }
}
const hostIdentity = () => withHost(({ hostId, generation }) => ({ hostId, generation }));
// V2 的 release 和 ifIdle 停机各有独立回执，退出后短期的 stop.json 已移除。
async function verifyIdleExit({ hostId, generation }) {
  const directory = join(env.AREAL_HARNESS_SERVICE_HOME, "host/operations");
  let release, stop;
  for (const name of await readdir(directory)) {
    const { receipt, evidence } = JSON.parse(await readFile(join(directory, name), "utf8"));
    if (receipt.hostId !== hostId || receipt.generation !== generation) continue;
    if (receipt.state !== "completed") continue;
    if (receipt.method === "host.release") release = receipt.requestId;
    if (receipt.strategy === "ifIdle" && evidence?.cleanExit) {
      stop = receipt.requestId;
      assert.deepEqual(evidence.cleanExit, { hostId, generation, requestId: stop });
      assert.ok(receipt.projects.every((item) => item.receipt?.state === "completed"));
    }
  }
  for (const id of [release, stop]) assert.match(id, /^[0-9a-f-]{36}$/);
}
async function stopFixtureHost(identity, records) {
  const host = new HostClient();
  const descriptor = join(env.AREAL_HARNESS_SERVICE_HOME, "host", "host.json");
  let checkDescriptor, failWatcher;
  const removed = new Promise((resolve, reject) => {
    failWatcher = reject;
    checkDescriptor = async () => {
      try {
        const current = JSON.parse(await readFile(descriptor, "utf8"));
        assert.equal(current.hostId, identity.hostId);
        assert.equal(current.generation, identity.generation);
      } catch (error) {
        if (error.code === "ENOENT") resolve();
        else reject(error);
      }
    };
  });
  // completed 先结算项目；原描述符在 Host 等待工作台退出后移除。
  const watcher = watch(dirname(descriptor), () => void checkDescriptor());
  watcher.on("error", failWatcher);
  removed.catch(() => {});
  try {
    await host.connect(env.AREAL_HARNESS_SERVICE_HOME);
    assert.deepEqual({ hostId: host.hostId, generation: host.generation }, identity);
    // GUI 退出时可能已独立停掉空闲项目，后续 cancel 的回执仅覆盖余下服务。
    const beforeStop = await services();
    const requestId = randomUUID();
    const reference = {
      kind: "stopHost",
      home: env.AREAL_HARNESS_SERVICE_HOME,
      hostId: identity.hostId,
      generation: identity.generation,
      requestId,
      strategy: "cancel",
    };
    await writeFile(
      join(scratch, `host-stop-${requestId}-reference.json`),
      JSON.stringify({ ...identity, requestId, services: records }, null, 2),
    );
    let stop;
    try {
      stop = await host.stop(requestId, identity.generation, "cancel");
    } catch (error) {
      const code = String(error?.code ?? "");
      const message = String(error?.message ?? error);
      if (!["ENOENT", "ECONNREFUSED"].includes(code) && !message.includes("Host connection closed"))
        throw error;
      host.close();
      const { readOfflineHostReceipt } = require("../scripts/support/host-cleanup.cjs");
      stop = await readOfflineHostReceipt(binary, reference);
    }
    await writeFile(
      join(scratch, `host-stop-${requestId}-receipt.json`),
      JSON.stringify(stop ?? null, null, 2),
    );
    assert.ok(stop, "original Host stop returned a completed receipt");
    assert.equal(stop.requestId, requestId);
    assert.equal(stop.hostId, identity.hostId);
    assert.equal(stop.generation, identity.generation);
    assert.equal(stop.state, "completed");
    for (const original of records) {
      const item = stop.projects?.find((value) => value.serviceId === original.serviceId);
      if (item) {
        assert.equal(item.serviceGeneration, original.generation);
        assert.equal(item.receipt?.state, "completed");
      } else {
        const prior = beforeStop.find((value) => value.serviceId === original.serviceId);
        assert.equal(prior?.generation, original.generation);
        assert.equal(prior.state, "stopped", "Missing receipt for a live service");
      }
      const cleanup = JSON.parse(
        await readFile(
          join(env.AREAL_HARNESS_SERVICE_HOME, "services", original.serviceId, "cleanup.json"),
          "utf8",
        ),
      );
      assert.equal(cleanup.identity.generation, original.generation);
      assert.equal(cleanup.cleanupConfirmed, true);
    }
    await checkDescriptor();
    await withSmokeDeadline(
      "original Host and project cleanup",
      () => Promise.all([removed, waitForApplicationStop(records)]),
      30000,
    );
  } finally {
    watcher.close();
    host.close();
  }
}
async function waitForPopupMotion(selector) {
  // Base UI 先移除起始样式，之后才创建过渡；此前 getAnimations() 可能为空。
  await page.locator(`${selector}:not([data-starting-style]):not([data-ending-style])`).waitFor();
  await evaluateFrames(page.locator(selector), async (el) => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await Promise.all(el.getAnimations().map((animation) => animation.finished));
  });
}
async function shot(name) {
  await page.screenshot({
    path: join(scratch, name + ".png"),
    scale: "css",
    animations: "disabled",
  });
  frames.push(name + ".png");
}
async function launch() {
  if (journey && !motionMode) {
    prepareRecording();
    await mkdir(join(scratch, "video"), { recursive: true });
  }
  const spawnStarted = performance.now();
  app = await electron.launch({
    ...(journey && !motionMode
      ? { recordVideo: { dir: join(scratch, "video"), size: { width: 1509, height: 949 } } }
      : {}),
    executablePath: process.env.AREAL_GUI_EXECUTABLE || require("electron"),
    // 原生恢复弹窗使用 bundle 级状态，独立 userData 仍会受之前崩溃影响；只在夹具忽略旧窗口。
    args: testBrowserArgs([
      ...(process.env.AREAL_GUI_EXECUTABLE
        ? []
        : [
            desktop,
            ...(hostMode && process.env.AREAL_E3_CDP_PORT
              ? ["--remote-debugging-port=" + process.env.AREAL_E3_CDP_PORT]
              : []),
          ]),
      ...(process.platform === "darwin" ? ["-ApplePersistenceIgnoreState", "YES"] : []),
    ]),
    env,
    timeout: 120000,
  });
  mark("spawn", spawnStarted);
  const windowStarted = performance.now();
  if (terminalMode) terminalElectronPids.push(app.process().pid);
  app.process().stderr.on("data", (d) => {
    if (String(d).includes("Error")) process.stderr.write(d);
  });
  page = await app.firstWindow();
  mark("firstWindow", windowStarted);
  page.setDefaultTimeout(15000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.locator("[data-testid=areal-workbench]").waitFor({ timeout: 120000 });
  // 本专项统计执行请求；提示预测由独立专项验收，避免辅助请求混入不重放断言。
  const preferencesChanged = await page.evaluate(() => {
    const key = "areal-gui:application-preferences";
    const preferences = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (preferences.nextPromptSuggestions === false) return false;
    localStorage.setItem(key, JSON.stringify({ ...preferences, nextPromptSuggestions: false }));
    return true;
  });
  if (preferencesChanged) {
    await page.reload();
    await page.locator("[data-testid=areal-workbench]").waitFor({ timeout: 120000 });
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 960));
  mark("startup-ready", spawnStarted);
}
async function openPanel(name) {
  if (await button("返回工作区").isVisible()) await button("返回工作区").click();
  if (name === "终端") {
    await page.keyboard.press("Control+Backquote");
    return;
  }
  const shortcuts = { 文件: "Meta+p", 改动: "Control+Shift+g", 预览: "Meta+t" };
  assert.ok(shortcuts[name], `current panel navigation exists for ${name}`);
  await page.keyboard.press(shortcuts[name]);
}
async function quit() {
  if (!app) return;
  const current = app;
  try {
    try {
      await withSmokeDeadline(
        "quit confirmation fixture",
        () =>
          current.evaluate(({ dialog }) => {
            dialog.showMessageBox = async () => ({ response: 0 });
          }),
        5000,
      );
    } finally {
      // 退出先等待已受理操作（20s），再核查停服和原进程退出；不能共用单阶段 20s 预算。
      await current.evaluate(({ app }) => app.quit());
      await closeSmokeApplication(current, 60000, { graceful: true });
    }
  } finally {
    app = null;
  }
}
async function hideWindow() {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await waitForSnapshot(
    async () =>
      !(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())),
    "window hidden after owned activity settles",
  );
}
async function revealWindow() {
  await app.evaluate(({ app }) => app.emit("activate"));
  await waitForSnapshot(
    async () =>
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
    "window visible after activate",
  );
}
console.log("GUI evidence:", scratch);
console.log("Core binary SHA-256 at start:", binarySha256AtStart);
try {
  await launch();
  if (terminalMode) {
    await waitForSnapshot(
      (snapshot) => snapshot.connection?.state === "ready",
      "bootstrap desktop",
    );
    const { HostClient } = require("@areal/client/node");
    const bootstrap = new HostClient();
    await bootstrap.connect(env.AREAL_HARNESS_SERVICE_HOME);
    terminalHostPids.push(
      JSON.parse(await readFile(join(env.AREAL_HARNESS_SERVICE_HOME, "host/host.json"), "utf8"))
        .pid,
    );
    const stop = await bootstrap.stop(randomUUID(), bootstrap.generation, "cancel");
    assert.equal(stop.state, "completed");
    assert.ok(stop.projects.every((project) => project.receipt?.state === "completed"));
    await writeFile(join(scratch, "terminal-bootstrap-stop.json"), JSON.stringify(stop, null, 2));
    bootstrap.close();
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 0 });
    });
    await closeSmokeApplication(app);
    app = null;
    await launch();
    const original = new HostClient();
    await original.connect(env.AREAL_HARNESS_SERVICE_HOME);
    terminalHostIdentity = { hostId: original.hostId, generation: original.generation };
    original.close();
  }
  const sandbox = await app.evaluate(({ BrowserWindow }) => {
    const p = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences();
    return {
      sandbox: p.sandbox,
      contextIsolation: p.contextIsolation,
      nodeIntegration: p.nodeIntegration,
    };
  });
  assert.deepEqual(sandbox, { sandbox: true, contextIsolation: true, nodeIntegration: false });
  await shot("01-empty");
  await app.evaluate(({ dialog }, workspace) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
  }, workspace);
  await button("不在项目中工作").click();
  await page.getByRole("menuitem", { name: "新建项目", exact: true }).click();
  if (desktopSettingsMode) {
    await waitForSnapshot((s) => !!project(s), "settings project registered");
    await page.waitForFunction(
      (id) => document.querySelector('[data-testid="areal-workbench"]')?.dataset.projectId === id,
      project(await state()).id,
    );
    await page
      .locator(
        '[data-testid="composer-model-trigger"][aria-label="选择模型 · fixture"]:not([aria-busy="true"])',
      )
      .waitFor();
  } else {
    await waitForSnapshot((s) => project(s)?.state?.connected, "project ready");
  }
  const pid = project(await state()).id;
  if (
    !process.env.AREAL_GUI_EXECUTABLE &&
    !terminalMode &&
    (!journey || (hostMode && process.env.AREAL_E4_NATIVE === "1"))
  ) {
    const host = new HostClient();
    await host.connect(env.AREAL_HARNESS_SERVICE_HOME);
    const { projects } = await host.status();
    host.close();
    const matching = projects.filter(({ registration }) => registration.workspace === workspace);
    assert.equal(matching.length, 1);
    await quit();
    const { serveSmokeBrowser } = await import("../../../scripts/shared-host-schedule-smoke.mjs");
    stopBrowser = await serveSmokeBrowser({
      core: binary,
      home: env.AREAL_HARNESS_SERVICE_HOME,
      registration: matching[0].registration,
    });
    await launch();
    await waitForSnapshot(
      (s) => project(s)?.state?.connected,
      "project reconnected to browser Host",
    );
    assert.equal(project(await state()).id, pid);
  }
  const selectFixtureProfile = async () => {
    await page.waitForFunction((id) => {
      const workbench = document.querySelector('[data-testid="areal-workbench"]');
      return workbench?.dataset.projectId === id && !workbench.dataset.threadId;
    }, pid);
    await waitForSnapshot(
      (s) => project(s)?.profiles?.some((p) => p.id === "standard" && p.revision === "v1"),
      "fixture profile standard:v1 ready",
    );
    await page.evaluate((id) => {
      const key = `areal-gui:draft:${id}:new`;
      localStorage.setItem(`${key}:profile`, JSON.stringify({ id: "standard", revision: "v1" }));
      window.dispatchEvent(new CustomEvent("areal-draft-change", { detail: key }));
    }, pid);
  };
  if (!desktopSettingsMode) {
    await selectFixtureProfile();
    await page.getByRole("button", { name: /^选择模型/ }).click();
    await page.getByRole("radio", { name: "fixture", exact: true }).click();
  }
  const input = () => page.locator("[data-testid=chat-input]");
  const turnCountOf = (s) =>
    Object.values(project(s).state.threads).reduce((n, t) => n + (t.turns?.length ?? 0), 0);
  const send = async (text) => {
    const count = turnCountOf(await state());
    await input().fill(text);
    await button("发送").click();
    await waitForSnapshot((s) => turnCountOf(s) > count, "turn admission");
  };
  if (terminalMode) {
    await send("准备终端验收");
    await waitForSnapshot(
      (s) =>
        Object.values(project(s).state.threads).some(
          (t) => t.turns?.at(-1)?.status === "completed",
        ),
      "terminal fixture thread ready",
    );
    const tid = await page
      .locator('[data-testid="areal-workbench"]')
      .getAttribute("data-thread-id");
    assert.ok(tid, "original fixture Thread is available");
    const processList = async () =>
      (await call("manage", { projectId: pid, threadId: tid, operation: "processes" })).data;
    const before = new Set((await processList()).map((item) => item.id));
    await openPanel("终端");
    await page.locator(".terminal-pane .xterm-screen").waitFor();
    const terminal = page.locator(".terminal-pane .xterm-helper-textarea").first();
    await terminal.waitFor({ state: "attached" });
    let first;
    await waitForSnapshot(async () => {
      first = (await processList()).find((item) => !before.has(item.id));
      return first?.state === "running" && first.processId;
    }, "original GUI terminal Runtime process running");
    assert.ok(first.id && first.processId);
    await writeFile(
      join(scratch, "terminal-first-process.json"),
      JSON.stringify({ projectId: pid, threadId: tid, process: first }, null, 2),
    );
    const output = async (id) => {
      const value = await call("manage", {
        projectId: pid,
        threadId: tid,
        operation: "processOutput",
        guiOwned: true,
        id,
        maxBytes: 8192,
      });
      return (value.chunks ?? [])
        .map((chunk) => Buffer.from(chunk.dataBase64, "base64").toString())
        .join("");
    };
    await page.waitForFunction(
      (id) =>
        [...document.querySelectorAll(".terminal-pane [data-terminal-id]")].some(
          (element) => element.getAttribute("data-terminal-id") === id,
        ),
      first.id,
    );
    await waitForSnapshot(async () => {
      const text = stripVTControlCharacters(await output(first.id));
      return /(?:^|[\r\n])[^\r\n]*[#$%>]\s*$/.test(text);
    }, "original terminal shell prompt ready");
    await writeFile(
      join(scratch, "terminal-first-ready.json"),
      JSON.stringify(
        { terminalId: first.id, processId: first.processId, promptReady: true },
        null,
        2,
      ),
    );
    const size = async (marker) => {
      await terminal.focus();
      await terminal.pressSequentially(`printf '${marker}\\n'; stty size`);
      await terminal.press("Enter");
      let match;
      await waitForSnapshot(async () => {
        match = (await output(first.id)).match(new RegExp(`${marker}\\r?\\n(\\d+) (\\d+)`));
        return match;
      }, `PTY size ${marker}`);
      return [Number(match[1]), Number(match[2])];
    };
    const initialSize = await size("AREAL_PTY_BEFORE");
    const oldBounds = await page.locator(".terminal-pane .xterm-screen").boundingBox();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 700));
    await page.waitForFunction(
      (width) =>
        document.querySelector(".terminal-pane .xterm-screen")?.getBoundingClientRect().width !==
        width,
      oldBounds.width,
    );
    const resized = await size("AREAL_PTY_AFTER");
    assert.notDeepEqual(resized, initialSize, "original PTY received resize");
    const activeTerminalTab = page
      .getByRole("tablist", { name: "侧边面板标签", exact: true })
      .getByRole("tab", { selected: true });
    const firstTabId = await activeTerminalTab.evaluate(
      (tab) => tab.closest("[data-side-pane-tab-id]")?.getAttribute("data-side-pane-tab-id") ?? "",
    );
    assert.match(firstTabId, /^terminal:/);
    assert.equal(
      await page.locator(".terminal-pane [data-terminal-id]").getAttribute("data-terminal-id"),
      first.id,
    );
    await activeTerminalTab.press("Delete");
    await page.locator(`[data-side-pane-tab-id="${firstTabId}"]`).waitFor({ state: "detached" });
    let firstCleanup;
    await waitForSnapshot(async () => {
      firstCleanup = (await processList()).find((item) => item.id === first.id);
      return firstCleanup?.cleanupConfirmed === true;
    }, "explicit original terminal cleanup");
    await writeFile(
      join(scratch, "terminal-first-cleanup.json"),
      JSON.stringify(firstCleanup, null, 2),
    );
    checks.push(
      "Electron xterm input/output and resize use the original PTY; explicit close confirms Runtime cleanup",
    );
    await openPanel("文件");
    const openSideTab = button("打开侧边面板标签页");
    await openSideTab.waitFor();
    await openSideTab.click();
    const terminalMenu = page.getByRole("menuitem", { name: /^终端/ });
    await terminalMenu.waitFor();
    await terminalMenu.click();
    let second;
    await waitForSnapshot(async () => {
      second = (await processList()).find((item) => item.id !== first.id && !before.has(item.id));
      return second?.state === "running" && second.processId;
    }, "second GUI terminal running before quit");
    assert.notEqual(
      second.processId,
      first.processId,
      "second terminal owns a new Runtime process",
    );
    await page.waitForFunction(
      (id) =>
        [...document.querySelectorAll(".terminal-pane [data-terminal-id]")].some(
          (element) => element.getAttribute("data-terminal-id") === id,
        ),
      second.id,
    );
    const secondTabId = await page
      .getByRole("tablist", { name: "侧边面板标签", exact: true })
      .getByRole("tab", { selected: true })
      .evaluate(
        (tab) =>
          tab.closest("[data-side-pane-tab-id]")?.getAttribute("data-side-pane-tab-id") ?? "",
      );
    assert.match(secondTabId, /^terminal:/);
    assert.notEqual(secondTabId, firstTabId);
    await writeFile(
      join(scratch, "terminal-reopen.json"),
      JSON.stringify(
        {
          firstTabId,
          firstTabDetached: true,
          sidePaneVisible: true,
          terminalMenuVisible: true,
          secondTabId,
          secondTerminalId: second.id,
          secondProcessId: second.processId,
        },
        null,
        2,
      ),
    );
    const { HostClient } = require("@areal/client/node");
    const host = new HostClient();
    await host.connect(env.AREAL_HARNESS_SERVICE_HOME);
    terminalHostClient = host;
    assert.deepEqual({ hostId: host.hostId, generation: host.generation }, terminalHostIdentity);
    const service = (await services()).find(
      (item) => item.workspace === workspace && item.state === "ready",
    );
    assert.ok(service, "original project service descriptor");
    terminalObserver = await connectCore(service.endpoint, service.authFile);
    await writeFile(
      join(scratch, "terminal-identities.json"),
      JSON.stringify(
        {
          projectId: pid,
          threadId: tid,
          first,
          second,
          host: terminalHostIdentity,
          serviceId: service.serviceId,
          serviceGeneration: service.generation,
          initialSize,
          resized,
        },
        null,
        2,
      ),
    );
    // 同一 GUI 来源上的 manage.command 走 Host journal；desktop.command 本身不入该 journal。
    const anchorCreateId = randomUUID();
    await writeFile(
      join(scratch, "terminal-anchor-create-intent.json"),
      JSON.stringify({ projectId: pid, requestId: anchorCreateId }, null, 2),
    );
    const anchor = await call("create", { projectId: pid, requestId: anchorCreateId });
    assert.ok(anchor.threadId && anchor.threadId !== tid, "scheduled task uses a separate anchor");
    const taskCreateId = randomUUID();
    await writeFile(
      join(scratch, "terminal-task-create-intent.json"),
      JSON.stringify(
        { projectId: pid, threadId: anchor.threadId, sourceThreadId: tid, requestId: taskCreateId },
        null,
        2,
      ),
    );
    const task = await call("manage", {
      projectId: pid,
      threadId: anchor.threadId,
      sourceThreadId: tid,
      requestId: taskCreateId,
      operation: "taskCreate",
      mode: "scheduled",
      objective: "TERMINAL_JOURNAL_FIXTURE",
      schedule: { at: Math.floor(Date.now() / 1000) + 3600, timeZone: "UTC" },
    });
    const bootstrap = await page.evaluate(() => window.arealDesktop.getHostTicket());
    const WebSocket = require("ws");
    const socket = new WebSocket(bootstrap.websocketUrl, { origin: "areal-ui://app" });
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const pending = new Map();
    socket.on("message", (bytes) => {
      const frame = JSON.parse(bytes.toString());
      const entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.error) entry.reject(Object.assign(new Error(frame.error.message), frame.error));
      else entry.resolve(frame.result);
    });
    const request = (method, params, commandId) =>
      new Promise((resolve, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`original ${method} response unknown`));
        }, 15000);
        pending.set(id, { resolve, reject, timer });
        socket.send(
          JSON.stringify({ version: 1, id, method, params, ...(commandId ? { commandId } : {}) }),
        );
      });
    try {
      const hello = await request("hello", {
        protocolVersions: [1],
        capabilities: ["gui-read-v1", "gui-write-v1"],
        ticket: bootstrap.ticket,
        expectedGeneration: bootstrap.generation,
      });
      assert.equal(hello.hostId, terminalHostIdentity.hostId);
      assert.equal(hello.generation, terminalHostIdentity.generation);
      const shell = await request("shell.subscribe", {});
      const sourceId = bootstrap.preferredSourceId;
      assert.ok(
        sourceId &&
          shell.snapshot.navigation.some(
            (source) =>
              source.sourceId === sourceId &&
              source.bindings.some((binding) => binding.alias === pid || binding.projectId === pid),
          ),
        "original GUI source binds the original project",
      );
      const commandId = randomUUID(),
        domainId = randomUUID();
      const params = {
        sourceId,
        projectId: pid,
        operation: "taskPause",
        taskId: task.id,
        expectedRevision: task.revision,
        requestId: domainId,
      };
      await writeFile(
        join(scratch, "terminal-journal-intent.json"),
        JSON.stringify({ commandId, params }, null, 2),
      );
      const receipt = await request("manage.command", params, commandId);
      assert.equal(receipt.submissionUnknown, false);
      assert.equal(receipt.receipt.id, task.id);
      assert.equal(receipt.receipt.paused, true);
      assert.deepEqual(await request("command.read", { commandId }), receipt);
      assert.deepEqual(await request("manage.command", params, commandId), receipt);
      await assert.rejects(
        request("manage.command", { ...params, expectedRevision: task.revision + 1 }, commandId),
        { code: "COMMAND_CONFLICT" },
      );
      const originalCore = await terminalObserver.call("areal/request/read", {
        requestId: domainId,
      });
      assert.ok(
        originalCore.data.some(
          (row) =>
            row.requestId === domainId &&
            row.method === "areal/task/pause" &&
            row.status === "completed" &&
            row.identity === "desktop-owner" &&
            row.result?.id === task.id &&
            row.result?.paused === true,
        ),
        "original Core request receipt is present",
      );
      await writeFile(
        join(scratch, "terminal-journal-receipt.json"),
        JSON.stringify(
          { sourceId, commandId, domainId, taskId: task.id, receipt, originalCore },
          null,
          2,
        ),
      );
      await call("manage", {
        projectId: pid,
        operation: "taskCancel",
        taskId: task.id,
        expectedRevision: receipt.receipt.revision,
      });
      checks.push(
        "same-source manage command journal returns its original receipt and rejects changed parameters",
      );
    } finally {
      socket.close();
    }
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 0 });
    });
    await closeSmokeApplication(app);
    app = null;
    const after = new HostClient();
    let secondCleanup;
    try {
      await after.connect(env.AREAL_HARNESS_SERVICE_HOME);
      assert.deepEqual(
        { hostId: after.hostId, generation: after.generation },
        terminalHostIdentity,
      );
      await waitForSnapshotAfterQuit(async () => {
        secondCleanup = (
          await terminalObserver.call("areal/process/list", { threadId: tid })
        ).data.find((item) => item.id === second.id);
        return secondCleanup?.cleanupConfirmed === true;
      });
    } finally {
      after.close();
    }
    await writeFile(
      join(scratch, "terminal-second-cleanup.json"),
      JSON.stringify(secondCleanup, null, 2),
    );
    checks.push(
      "GUI quit preserves the original Host and confirms its second terminal Runtime cleanup",
    );
    host.close();
    terminalHostClient = null;
  } else if (journey) {
    await journey.run({
      app: () => app,
      page: () => page,
      state,
      call,
      until: waitForSnapshot,
      button,
      launch,
      quit,
      received,
      checks,
      previewUrl,
      binary,
      env,
      gui,
      sendReady,
    });
  } else {
    // 通用提示入口是短暂 toast；后续真实发送不应把它升级为常驻错误。
    await page.evaluate(() =>
      document.dispatchEvent(
        new CustomEvent("areal:toast", {
          detail: "thread is busy or the target turn is stale",
        }),
      ),
    );
    const toast = page.getByTestId("toast");
    await toast.filter({ hasText: "thread is busy or the target turn is stale" }).waitFor();
    await send("检查当前项目");
    const tid = await page.locator("[data-testid=areal-workbench]").getAttribute("data-thread-id");
    assert.ok(tid);
    const readStoredThread = await withHost(async (host) =>
      storedThreadReader((await host.listProjects()).projects, pid, workspace, tid),
    );
    let firstTurn;
    await waitForSnapshot(async () => {
      const record = await readStoredThread();
      firstTurn = record.thread.turns.at(-1);
      return firstTurn?.status === "completed";
    }, "first send");
    await page.locator(`[data-turn-id="${firstTurn.id}"][data-turn-status="completed"]`).waitFor();
    await toast.waitFor({ state: "hidden" });
    assert.equal(
      await page.locator('[data-testid="feedback-notice"][data-tone="error"]').count(),
      0,
    );
    assert.equal(project(await state()).configurations[tid].profile.id, "standard");
    assert.equal(project(await state()).configurations[tid].profile.revision, "v1");
    const current = (s) => project(s).state.threads[tid];
    await shot("02-conversation");
    checks.push("sandboxed Electron; project picker; first send; real Core/Runtime and local SSE");
    checks.push(
      "transient toast clears without becoming persistent feedback after real Core acceptance",
    );
    mark("fixture-ready", started);
    await runMigration(
      selection,
      {
        async resources() {
          // 子对话只改变侧面板；真实子 Thread、工具记录与停止结果由 Core 提供。
          const reference = await page.evaluate(
            async ({ pid }) => {
              const params = {
                projectId: pid,
                threadId: document.querySelector("[data-testid=areal-workbench]").dataset.threadId,
                operation: "upload",
                mime: "image/png",
                bytes: Uint8Array.from(
                  atob(
                    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=",
                  ),
                  (char) => char.charCodeAt(0),
                ),
              };
              const observer = globalThis[Symbol.for("areal.host.read")];
              return observer.call("media", params);
            },
            { pid },
          );
          await call("send", {
            projectId: pid,
            threadId: tid,
            text: "启动子任务",
            attachments: [{ type: "image", url: reference.uri }],
          });
          await waitForSnapshot(
            async () =>
              (
                await call("manage", {
                  projectId: pid,
                  parentThreadId: tid,
                  operation: "agents",
                  limit: 30,
                })
              ).data.length === 3,
            "three real children",
          );
          const children = (
            await call("manage", {
              projectId: pid,
              parentThreadId: tid,
              operation: "agents",
              limit: 30,
            })
          ).data;
          const doneChild = children.find((t) => t.preview === "子任务完成");
          const liveChild = children.find((t) => t.preview === "子任务等待停止");
          assert.ok(doneChild && liveChild);
          await waitForSnapshot(async () => {
            const results = await call("manage", {
              projectId: pid,
              parentThreadId: tid,
              operation: "agentWait",
              threadIds: children.map((child) => child.id),
              timeoutMs: 0,
            });
            return (
              results.data.filter((result) => result.status === "completed").length === 2 &&
              results.data.find((result) => result.threadId === liveChild.id)?.status ===
                "inProgress"
            );
          }, "two completed children and one live child");
          const backgroundProcess = await call("manage", {
            projectId: pid,
            threadId: tid,
            operation: "processStart",
            requestId: randomUUID(),
            argv: ["/bin/sh", "-c", "printf 'Resource process ready\\n'; sleep 300"],
            cwd: "workspace://repo",
            lifetime: "thread",
            tty: false,
          });
          assert.ok(backgroundProcess.id);
          const backgroundState = await call("manage", {
            projectId: pid,
            threadId: tid,
            operation: "process",
            id: backgroundProcess.id,
          });
          assert.equal(backgroundState.process.state, "running", JSON.stringify(backgroundState));
          assert.ok(
            backgroundState.process.processId,
            "a start receipt alone does not prove Runtime execution",
          );
          const mainWidth = await page
            .locator("[data-testid=chat-view]")
            .evaluate((el) => el.getBoundingClientRect().width);
          await button("任务资源").click();
          const resources = page.getByRole("complementary", { name: "任务上下文", exact: true });
          await resources.getByRole("button", { name: /^查看全部子代理（3） / }).waitFor();
          await resources.getByRole("button").filter({ hasText: "改动" }).waitFor();
          await resources.getByRole("heading", { name: "后台进程", exact: false }).waitFor();
          const agentSummary = resources.getByRole("region", { name: "子代理", exact: true });
          await agentSummary.locator(`[data-agent-avatar="${liveChild.id}"]`).waitFor();
          await agentSummary.getByText("2 个已完成", { exact: true }).waitFor();
          // 摘要头像优先展示仍运行的子任务，总数由“查看全部”入口表达。
          assert.equal(await agentSummary.locator("[data-agent-avatar]").count(), 1);
          assert.equal(
            await agentSummary.locator(`[data-agent-avatar="${doneChild.id}"]`).count(),
            0,
          );
          assert.equal(
            await page
              .locator("[data-testid=chat-view]")
              .evaluate((el) => el.getBoundingClientRect().width),
            mainWidth,
          );
          // 等待入场缩放结束再检查最终宽度，避免把动画中的 98% 尺寸当成布局回归。
          const resourcesPopup = '[data-slot="popover-content"]:has(.task-resources-popup)';
          await waitForPopupMotion(resourcesPopup);
          assert.equal(
            await page.locator(resourcesPopup).evaluate((el) => el.getBoundingClientRect().width),
            312, // 默认 14px 界面字号 × 22，加共享行内间距的一半。
          );
          await page.keyboard.press("Escape");
          await resources.waitFor({ state: "hidden" });
          await page.waitForFunction(
            () => document.activeElement?.getAttribute("aria-label") === "任务资源",
          );
          assert.equal(
            await button("任务资源").evaluate((el) => el === document.activeElement),
            true,
          );
          await button("任务资源").click();
          await resources.getByRole("button", { name: "预览图片 消息图片", exact: true }).waitFor();
          await resources.getByRole("button", { name: "预览图片 消息图片", exact: true }).click();
          await page.getByRole("button", { name: "关闭图片预览", exact: true }).waitFor();
          await page.waitForFunction(() =>
            document.activeElement?.closest('[data-slot="dialog-content"]'),
          );
          await waitForPopupMotion('[data-slot="dialog-content"]');
          await page.keyboard.press("Escape");
          await page
            .getByRole("button", { name: "关闭图片预览", exact: true })
            .waitFor({ state: "hidden" });
          await resources.waitFor();
          await resources.getByRole("button").filter({ hasText: "改动" }).waitFor();
          const changes = resources.getByRole("button").filter({ hasText: "改动" });
          assert.match(await changes.getAttribute("aria-label"), /1\s*个文件/);
          assert.match(await changes.innerText(), /\+1/);
          assert.match(await changes.innerText(), /−1/);
          await resources.getByRole("heading", { name: "workspace", exact: true }).click();
          await waitForPopupMotion(".task-resources-popup");
          await writeFile(
            join(scratch, "resource-layout.json"),
            JSON.stringify(
              await page.locator(".task-resources-popup").evaluate((el) => ({
                width: el.getBoundingClientRect().width,
                background: getComputedStyle(el).backgroundColor,
                backgroundImage: getComputedStyle(el).backgroundImage,
                token: getComputedStyle(el).getPropertyValue("--color-popover"),
                menuToken: getComputedStyle(el).getPropertyValue("--color-menu"),
                pageBackground: getComputedStyle(el).getPropertyValue("--color-background"),
                headings: [...el.querySelectorAll("h3")].map((h) => ({
                  text: h.textContent,
                  weight: getComputedStyle(h).fontWeight,
                })),
              })),
              null,
              2,
            ),
          );
          await shot("02r-task-resources");
          await page
            .locator(".task-resources-popup")
            .screenshot({ path: join(scratch, "02r-task-resources-crop.png") });
          const liveAvatar = await resources
            .locator(`[data-agent-avatar="${liveChild.id}"]`)
            .getAttribute("src");
          assert.ok(liveAvatar.startsWith("data:image/svg+xml"));
          const liveAgentCard = page
            .locator("[data-testid=chat-view]")
            .getByRole("button", { name: `打开 ${liveChild.id} 子对话`, exact: true });
          assert.equal(await liveAgentCard.count(), 1);
          assert.equal(
            await liveAgentCard.locator(".agent-spawn-title").innerText(),
            "子任务等待停止",
          );
          await resources.getByRole("button", { name: /^查看全部子代理（3） / }).click();
          const agentsPanel = page.getByRole("region", { name: "子代理面板", exact: true });
          await agentsPanel.locator(`[data-agent-id="${liveChild.id}"]`).waitFor();
          assert.deepEqual(
            (
              await agentsPanel
                .locator("[data-agent-id]")
                .evaluateAll((rows) => rows.map((row) => row.dataset.agentId))
            ).sort(),
            children.map((child) => child.id).sort(),
          );
          await agentsPanel.locator(`[data-agent-id="${liveChild.id}"]`).click();
          await page
            .locator(`[data-agent-conversation="${liveChild.id}"] [data-turn-status=inProgress]`)
            .waitFor();
          assert.equal(
            await page.locator("[data-testid=areal-workbench]").getAttribute("data-thread-id"),
            tid,
          );
          assert.equal(await input().count(), 1);
          await input().fill("主对话草稿保持");
          assert.equal(
            await agentsPanel
              .locator(`header [data-agent-avatar="${liveChild.id}"]`)
              .getAttribute("src"),
            liveAvatar,
          );
          // CONV-PARALLEL-01：父时间线子代理行使用中性图标，不渲染彩色头像。
          assert.equal(
            await page
              .locator(`[data-testid=chat-view] [data-agent-avatar="${liveChild.id}"]`)
              .count(),
            0,
          );
          await shot("02a-agent-running");
          await agentsPanel.getByRole("button", { name: "关闭子代理面板", exact: true }).click();
          await resources.waitFor();
          await page.keyboard.press("Escape");
          await resources.waitFor({ state: "hidden" });
          const afterClose = await call("manage", {
            projectId: pid,
            parentThreadId: tid,
            operation: "agentWait",
            threadIds: [liveChild.id],
            timeoutMs: 0,
          });
          assert.equal(afterClose.data[0].status, "inProgress");
          await page
            .locator("[data-testid=chat-view]")
            .getByRole("button", { name: `打开 ${liveChild.id} 子对话`, exact: true })
            .click();
          await page
            .locator(`[data-agent-conversation="${liveChild.id}"] [data-turn-status=inProgress]`)
            .waitFor();
          await button("任务资源").click();
          await resources.getByRole("button").filter({ hasText: "改动" }).click();
          assert.equal(
            await page.locator("[data-testid=workspace-review]").getAttribute("data-review-source"),
            "git",
          );
          await page.getByRole("button", { name: "改动范围", exact: true }).waitFor();
          assert.equal(
            await page.getByRole("button", { name: "改动范围", exact: true }).innerText(),
            "未暂存的更改",
          );
          await button("任务资源").click();
          await resources.getByRole("button", { name: /^查看全部子代理（3） / }).click();
          await agentsPanel.locator(`[data-agent-id="${doneChild.id}"]`).click();
          await page
            .locator(`[data-agent-conversation="${doneChild.id}"] [data-turn-status=completed]`)
            .waitFor();
          assert.equal(await input().innerText(), "主对话草稿保持");
          const donePane = page.locator(`[data-agent-conversation="${doneChild.id}"]`);
          assert.equal(await donePane.locator(".user-message").count(), 1);
          await donePane
            .locator('[data-testid="turn-elapsed"] button[aria-expanded], .turn-progress-summary')
            .click();
          const doneTool = donePane.locator(".tool-event").first();
          await doneTool.waitFor();
          await doneTool.locator("button[aria-expanded]").click();
          await donePane.getByLabel("工具结果", { exact: true }).waitFor();
          const doneAvatar = await agentsPanel
            .locator(`header [data-agent-avatar="${doneChild.id}"]`)
            .getAttribute("src");
          assert.ok(doneAvatar.startsWith("data:image/svg+xml"));
          assert.equal(
            await page
              .locator(`[data-testid=chat-view] [data-agent-avatar="${doneChild.id}"]`)
              .count(),
            0,
          );
          await shot("02b-agent-completed");
          await agentsPanel.getByRole("button", { name: "关闭子代理面板", exact: true }).click();
          await resources.waitFor();
          await page.keyboard.press("Escape");
          await resources.waitFor({ state: "hidden" });
          await liveAgentCard.click();
          const executions = (
            await call("manage", { projectId: pid, parentThreadId: tid, operation: "executions" })
          ).data;
          const liveExecution = executions.find((item) => item.threadId === liveChild.id);
          assert.ok(liveExecution?.executionId, "live child execution identity is available");
          await call("manage", {
            projectId: pid,
            parentThreadId: tid,
            executionId: liveExecution.executionId,
            operation: "executionCancel",
            mode: "force",
          });
          await page
            .locator(`[data-agent-conversation="${liveChild.id}"] [data-turn-status=interrupted]`)
            .waitFor();
          await button("新会话").click();
          assert.equal(await page.locator("[data-agent-conversation]").count(), 0);
          await page.locator(`#areal-sidebar [data-thread-id="${tid}"]`).first().click();
          await page
            .locator(`[data-agent-conversation="${liveChild.id}"] [data-turn-status=interrupted]`)
            .waitFor();
          assert.equal(await input().innerText(), "主对话草稿保持");
          assert.ok(finishAgentParent);
          const parentTurnId = current(await state()).turns.at(-1).id;
          finishAgentParent();
          await waitForSnapshot(async () => {
            const record = await readStoredThread();
            return (
              record.thread.turns.find((turn) => turn.id === parentTurnId)?.status === "completed"
            );
          }, "parent completes after child stop");
          await page
            .locator(`[data-turn-id="${parentTurnId}"][data-turn-status="completed"]`)
            .waitFor();
          await shot("02c-agent-interrupted");
          await button("关闭面板").click();
          await input().fill("");
          await call("manage", {
            projectId: pid,
            threadId: tid,
            operation: "processTerminate",
            id: backgroundProcess.id,
          });
          checks.push(
            "Core children: compact 268px four-group resources, Escape/focus, running/completed/interrupted side conversations, switching/closing preserve parent and composer draft",
          );
          const executionList = await call("manage", {
            projectId: pid,
            parentThreadId: tid,
            operation: "executions",
            offset: 0,
            limit: 50,
          });
          const execution = executionList.data.find((item) => item.threadId === doneChild.id);
          assert.ok(execution?.executionId);
          assert.equal(execution.settled, true);
          assert.equal(execution.verification.status, "notRun");
          assert.equal(execution.delivery.status, "notRequired");
          await button("任务操作").click();
          await page.getByRole("menuitem", { name: "查看调用轨迹", exact: true }).waitFor();
          assert.deepEqual(await page.getByRole("menuitem").allTextContents(), [
            "反馈问题",
            "查看调用轨迹",
          ]);
          await page.keyboard.press("Escape");
          checks.push(
            "delegation inspection preserves distinct verification/delivery states; current child resources remain navigable and task actions expose feedback and call trace",
          );
          return { resources, agentsPanel, doneChild, donePane, doneAvatar };
        },
        async turns() {
          await send("审批写入");
          await button("允许一次").click();
          await waitForSnapshot(
            (s) => current(s).turns.at(-1)?.status === "completed",
            "approved write",
          );
          assert.equal(await readFile(join(workspace, "approved.txt"), "utf8"), "approved once");
          await send("需要问答");
          const questionTurnId = current(await state()).turns.at(-1).id;
          await page.getByRole("radio", { name: /最小修改/ }).click();
          await page
            .getByRole("region", { name: "需要你的回答", exact: true })
            .getByRole("button", { name: "发送", exact: true })
            .click();
          await waitForSnapshot(async () => {
            const record = await readStoredThread();
            const turn = record.thread.turns.at(-1);
            return turn?.id === questionTurnId && turn.status === "completed";
          }, "question resumed");
          await page
            .locator(`[data-turn-id="${questionTurnId}"][data-turn-status="completed"]`)
            .waitFor();
          checks.push("tool approval executes filesystem write; question reply resumes same turn");
          await send("等待停止");
          await waitForSnapshot((s) => current(s).turns.at(-1)?.status === "inProgress", "running");
          await call("stop", {
            projectId: pid,
            threadId: tid,
            turnId: current(await state()).turns.at(-1).id,
            requestId: randomUUID(),
          });
          await waitForSnapshot((s) => current(s).turns.at(-1)?.status !== "inProgress", "stopped");
          checks.push("explicit turn cancellation");
          // 未完成的目标必须先暂停并结算，清除后同一聊天仍能接受普通消息。
          const beforeGoal = await call("manage", {
            projectId: pid,
            threadId: tid,
            operation: "goal",
          });
          await call("manage", {
            projectId: pid,
            threadId: tid,
            operation: "goalCreate",
            objective: "后台持续执行",
            expectedRevision: beforeGoal.revision,
            maxTurns: 3,
          });
          await waitForSnapshot(
            (s) => current(s).goals?.goal?.status === "active" && !!finishBackground,
            "goal running",
          );
          assert.equal(await button("清除目标").isDisabled(), true);
          await button("暂停目标").click();
          await waitForSnapshot(
            (s) => current(s).goals?.goal?.settling === true,
            "goal cancellation settling",
          );
          assert.equal(await button("清除目标").isDisabled(), true);
          const goalTurnId = current(await state()).turns.at(-1).id;
          finishBackground();
          let settledGoalTurn;
          await waitForSnapshot(async () => {
            const record = await readStoredThread();
            settledGoalTurn = record.thread.turns.find((turn) => turn.id === goalTurnId);
            return (
              record.thread.goals?.goal?.status === "paused" &&
              !record.thread.goals.goal.settling &&
              settledGoalTurn &&
              settledGoalTurn.status !== "inProgress" &&
              (await button("清除目标").isEnabled())
            );
          }, "goal paused and settled");
          await page
            .locator(`[data-turn-id="${goalTurnId}"][data-turn-status="${settledGoalTurn.status}"]`)
            .waitFor();
          await button("清除目标").click();
          await waitForSnapshot(
            (s) => current(s).goals?.goal === null && !project(s).pending.length,
            "unfinished goal cleared",
          );
          await send("目标清除后发送普通消息");
          await waitForSnapshot(
            (s) => current(s).turns.at(-1)?.status === "completed",
            "message after clearing goal",
          );
          assert.equal(
            await page.locator('[data-testid="feedback-notice"][data-tone="error"]').count(),
            0,
          );
          assert.equal(current(await state()).goals.goal, null);
          checks.push(
            "unfinished Goal pause settles before clear; same chat accepts a normal message after clear",
          );
        },
        async workspace() {
          await openPanel("文件");
          await page.getByRole("treeitem", { name: "hello.ts", exact: true }).click();
          await button("文件更多").click();
          await page.getByRole("menuitem", { name: "编辑代码", exact: true }).click();
          await page
            .getByLabel("编辑 hello.ts", { exact: true })
            .fill('export const hello = "edited";\n');
          await button("保存").click();
          await page.getByText("文件已保存", { exact: true }).waitFor();
          assert.match(await readFile(join(workspace, "hello.ts"), "utf8"), /edited/);
          await shot("03-files");
          await openPanel("改动");
          await shot("04-diff");
          await button("关闭面板").click();
          checks.push("native file edit and Git diff panel");
          const before = await call("manage", {
            projectId: pid,
            threadId: tid,
            operation: "processes",
          });
          const existing = new Set(before.data.map(({ id }) => id));
          await openPanel("终端");
          const terminal = page.locator(".xterm-helper-textarea");
          await page.locator(".terminal-pane .xterm-screen").waitFor();
          await terminal.waitFor({ state: "attached" });
          let terminalProcess;
          await waitForSnapshot(async () => {
            const records = await call("manage", {
              projectId: pid,
              threadId: tid,
              operation: "processes",
            });
            const process = records.data.find((item) => !existing.has(item.id));
            if (process?.state === "failed") assert.fail(JSON.stringify(process));
            if (process?.state !== "running" || !process.processId) return false;
            terminalProcess = process;
            return true;
          }, "UI terminal Runtime process running");
          await page.waitForFunction(
            (id) =>
              [...document.querySelectorAll(".terminal-pane [data-terminal-id]")].some(
                (element) => element.getAttribute("data-terminal-id") === id,
              ),
            terminalProcess.id,
          );
          await waitForSnapshot(async () => {
            const result = await call("manage", {
              projectId: pid,
              threadId: tid,
              operation: "processOutput",
              guiOwned: true,
              id: terminalProcess.id,
              maxBytes: 4096,
            });
            const text = (result.chunks ?? [])
              .map((chunk) => Buffer.from(chunk.dataBase64, "base64").toString())
              .join("");
            return /(?:^|[\r\n])[^\r\n]*[#$%>]\s*$/.test(stripVTControlCharacters(text));
          }, "UI terminal shell prompt ready");
          await terminal.focus();
          await terminal.pressSequentially("printf 'AREAL_TERMINAL_OK\\n'");
          await terminal.press("Enter");
          let output = "";
          for (let i = 0; i < 100; i++) {
            const processes = await call("manage", {
              projectId: pid,
              threadId: tid,
              operation: "processes",
            });
            if (processes.data?.length) {
              const result = await call("manage", {
                projectId: pid,
                threadId: tid,
                operation: "processOutput",
                guiOwned: true,
                id: terminalProcess.id,
                maxBytes: 4096,
              });
              output = (result.chunks ?? [])
                .map((chunk) => Buffer.from(chunk.dataBase64, "base64").toString())
                .join("");
              if (output.includes("AREAL_TERMINAL_OK")) break;
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          assert.match(output, /AREAL_TERMINAL_OK/);
          await shot("05-terminal");
          await button("关闭面板").click();
          checks.push("real Runtime PTY with input/output");
          await openPanel("预览");
          const { openMigrationPreview, closeHostPreview } =
            await import("./conversation-native.mjs");
          let mode = "bundled";
          if (packagedResources) {
            const build = JSON.parse(
              await readFile(join(packagedResources, "desktop-build.json"), "utf8"),
            );
            mode = build.browserRuntimeMode;
            assert.equal(
              mode,
              existsSync(join(packagedResources, "areal-browser")) ? "bundled" : "external",
            );
            if (mode === "external") {
              const core = JSON.parse(
                await readFile(join(packagedResources, "areal-core/manifest.json"), "utf8"),
              );
              assert.match(build.browserRuntime?.descriptorSha256, /^[a-f0-9]{64}$/);
              assert.equal(
                core.browserRuntimeDescriptorSha256,
                build.browserRuntime.descriptorSha256,
              );
            }
          }
          await openMigrationPreview(page, previewUrl, mode);
          if (mode === "bundled") {
            await waitForSnapshot(() => previewLoads.length, "isolated page loaded");
            assert.deepEqual(previewLoads, ["/preview/loaded/undefined"]);
            checks.push("Host browser renders local page with no desktop bridge");
          } else {
            assert.deepEqual(previewLoads, []);
            checks.push(
              "External browser offers download and signed offline import before first use",
            );
          }
          await shot("06-preview");
          await closeHostPreview(page);
          await button("设置").click();
          await button("手机连接").click();
          await shot("06-mobile-settings");
          await button("外观").click();
          await shot("06-settings");
          await button("返回应用").click();
          checks.push("settings navigation and appearance");
        },
        async background() {
          await input().fill("保留未发送草稿");
          // Turn 可先进入 inProgress；必须等本次请求抵达，不能复用之前 Goal 的完成回调。
          finishBackground = undefined;
          const beforeBackground = await readCoreThread({
            binary,
            env,
            gui,
            workspace,
            project: project(await state()),
            threadId: tid,
          });
          await call("send", { projectId: pid, threadId: tid, text: "后台持续执行" });
          let backgroundThread;
          await waitForSnapshot(async (s) => {
            backgroundThread = await readCoreThread({
              binary,
              env,
              gui,
              workspace,
              project: project(s),
              threadId: tid,
            });
            return (
              backgroundThread.turns.length === beforeBackground.turns.length + 1 &&
              backgroundThread.turns.at(-1)?.status === "inProgress" &&
              finishBackground
            );
          }, "background started");
          const turnCount = backgroundThread.turns.length;
          const backgroundTurnId = backgroundThread.turns.at(-1).id;
          await page
            .locator(`[data-turn-id="${backgroundTurnId}"][data-turn-status="inProgress"]`)
            .waitFor();
          const requestCount = received.length;
          const adapter = await readFixtureHost(env);
          const adapterAuth = JSON.parse(
            await readFile(join(env.AREAL_HARNESS_SERVICE_HOME, "host/auth.json"), "utf8"),
          );
          const applicationPid = app.process().pid;
          await hideWindow();
          process.kill(applicationPid, 0);
          process.kill(adapter.pid, 0);
          finishBackground();
          await revealWindow();
          await waitForSnapshot(async (s) => {
            const record = await readStoredThread();
            return (
              project(s)?.state?.connected &&
              record.thread.turns.length === turnCount &&
              record.thread.turns.at(-1)?.id === backgroundTurnId &&
              record.thread.turns.at(-1)?.status === "completed"
            );
          }, "recover after window close");
          await page
            .locator(`[data-turn-id="${backgroundTurnId}"][data-turn-status="completed"]`)
            .waitFor();
          assert.equal(received.length, requestCount);
          assert.equal(await input().textContent(), "保留未发送草稿");
          await shot("07-background-recovered");
          checks.push(
            "window close preserves the application and running Core turn; reopen restores history/draft without replay",
          );
          return { adapter, adapterAuth, turnCount, backgroundTurnId, requestCount };
        },
        async restoreChildren(
          { resources, agentsPanel, doneChild, donePane, doneAvatar },
          { requestCount },
        ) {
          await button("任务资源").click();
          await resources.getByRole("button", { name: /^查看全部子代理（3） / }).click();
          await agentsPanel.locator(`[data-agent-id="${doneChild.id}"]`).click();
          await page
            .locator(`[data-agent-conversation="${doneChild.id}"] [data-turn-status=completed]`)
            .waitFor();
          // 重新挂载的已完成过程组默认收起，先展开再等恢复的工具记录出现。
          const restoredProgress = donePane.locator(
            '[data-testid="turn-elapsed"] button[aria-expanded], .turn-progress-summary',
          );
          if ((await restoredProgress.getAttribute("aria-expanded")) === "false")
            await restoredProgress.click();
          await donePane.locator(".tool-event").first().waitFor();
          assert.equal(
            await agentsPanel
              .locator(`header [data-agent-avatar="${doneChild.id}"]`)
              .getAttribute("src"),
            doneAvatar,
          );
          assert.equal(received.length, requestCount);
          await shot("07a-agent-restored");
          await button("关闭面板").click();
          checks.push(
            "child messages/tools and local avatar identity restore after window reopen without provider replay",
          );
        },
        async recovery({ adapter, adapterAuth, turnCount, backgroundTurnId }) {
          const subscription = await call("chatgpt", { operation: "status", provider: "openai" });
          assert.equal(subscription.state, "signed_out");
          assert.equal(subscription.authenticated, false);
          assert.ok(subscription.sourceId);
          process.kill(adapter.pid, "SIGKILL");
          for (let i = 0; i < 100; i++) {
            try {
              process.kill(adapter.pid, 0);
            } catch {
              break;
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          assert.throws(
            () => process.kill(adapter.pid, 0),
            (error) => error.code === "ESRCH",
            "the fault-injected adapter has exited",
          );
          await waitForSnapshot(
            (s) => s.connection?.state !== "ready",
            "observe adapter disconnection",
          );
          const started = await page.evaluate(() =>
            window.arealDesktop.hostLifecycle({ operation: "start" }),
          );
          assert.equal(started.ok, true, JSON.stringify(started.error));
          await waitForSnapshot(async (s) => {
            const next = await readFixtureHost(env).catch(() => null);
            return next && next.pid !== adapter.pid && project(s)?.state?.connected;
          }, "recover after adapter exit");
          const recoveredAuth = JSON.parse(
            await readFile(join(env.AREAL_HARNESS_SERVICE_HOME, "host/auth.json"), "utf8"),
          );
          const restored = await call("chatgpt", { operation: "status", provider: "openai" });
          assert.equal(restored.sourceId, subscription.sourceId);
          assert.equal(restored.state, "signed_out");
          assert.equal(restored.authenticated, false);
          await send("适配器重连后继续");
          let continuedTurn;
          await waitForSnapshot(async () => {
            const record = await readStoredThread();
            continuedTurn = record.thread.turns.at(-1);
            return (
              record.thread.turns.length === turnCount + 1 &&
              continuedTurn?.id !== backgroundTurnId &&
              continuedTurn?.status === "completed"
            );
          }, "continued after adapter exit");
          await page
            .locator(`[data-turn-id="${continuedTurn.id}"][data-turn-status="completed"]`)
            .waitFor();
          const publicState = JSON.stringify(await state());
          for (const token of [adapterAuth, recoveredAuth]) {
            assert.ok(typeof token === "string" && token.length > 0);
            assert.ok(!publicState.includes(token));
          }
          checks.push(
            "adapter restart reuses Core history and local capability; no tokens exposed in renderer snapshot",
          );
          const beforeQuit = (await services()).filter(
            (record) => record.workspace === workspace && record.state !== "stopped",
          );
          assert.ok(beforeQuit.length > 0, "cold reopen starts from a real live GUI service");
          const beforeQuitHost = await hostIdentity();
          const beforeQuitHostRecord = await readFixtureHost(env);
          const beforeQuitThread = (await readStoredThread()).thread;
          assert.equal(beforeQuitThread.turns.length, turnCount + 1);
          const requestsBeforeQuit = received.length;
          // 桌面普通退出先记录 release 请求，等同代 Host 完成 ifIdle 停止后再继续冷启动。
          await input().fill("冷启动保留草稿");
          await quit();
          await waitForApplicationStop(beforeQuit);
          await waitForSnapshotAfterQuit(
            async () => !(await readFixtureHost(env)),
            "GUI exit removes the completed Host descriptor",
          );
          await waitForSnapshotAfterQuit(() => {
            try {
              process.kill(beforeQuitHostRecord.pid, 0);
              return false;
            } catch (error) {
              if (error.code === "ESRCH") return true;
              throw error;
            }
          }, "GUI exit stops the Desktop-owned Host process");
          await verifyIdleExit(beforeQuitHost);
          await launch();
          await waitForSnapshot(
            (s) => project(s)?.state?.connected,
            "cold application reconnects to the project",
          );
          const reopenedHost = await hostIdentity();
          assert.notEqual(
            reopenedHost.generation,
            beforeQuitHost.generation,
            "cold reopen starts a new Desktop-owned Host generation",
          );
          await page.locator(`[data-testid="areal-workbench"][data-thread-id="${tid}"]`).waitFor();
          const reopenedThread = (await readStoredThread()).thread;
          assert.deepEqual(
            reopenedThread.turns.map(({ id, status }) => ({ id, status })),
            beforeQuitThread.turns.map(({ id, status }) => ({ id, status })),
          );
          const lastTurn = beforeQuitThread.turns.at(-1);
          await page
            .locator(`[data-turn-id="${lastTurn.id}"][data-turn-status="${lastTurn.status}"]`)
            .waitFor();
          assert.equal(
            received.length,
            requestsBeforeQuit,
            "cold application reopen never replays model requests",
          );
          assert.equal(await input().textContent(), "冷启动保留草稿");
          checks.push(
            "application exit releases and stops its idle Host generation; cold reopen starts a new Host generation and restores history and draft without replay",
          );
          const scheduledOwner = await call("projectless", {
            operation: "prepare",
            requestId: randomUUID(),
          });
          await writeFile(
            join(scheduledOwner.cwd, "hello.ts"),
            await readFile(join(workspace, "hello.ts")),
          );
          const schedules = (method, params) =>
            withHost((host) => {
              assert.equal(host.generation, reopenedHost.generation);
              return host.request("schedules." + method, params);
            });
          const scheduled = await schedules("create", {
            requestId: randomUUID(),
            expectedRevision: 0,
            scopeKind: "project",
            projectId: scheduledOwner.projectId,
            title: "检查当前项目",
            objective: "检查当前项目",
            schedule: {
              version: 1,
              rule: { kind: "once", at: Math.floor(Date.now() / 1000) + 3 },
              misfire: { kind: "coalesce" },
              overlap: "skip",
            },
          });
          assert.equal(scheduled.status, "completed");
          const { taskId } = scheduled;
          assert.ok(taskId);
          await hideWindow();
          const readTask = async () => (await schedules("read", { taskId })).task;
          // 在窗口隐藏期间读取原任务回执，避免重新激活后才执行也被判通过。
          const hidden = await until(readTask, "scheduled run while hidden", {
            timeout: 10000,
            accept: (task) => task.runs?.length && task.runs.at(-1).completedAt != null,
          });
          assert.equal(hidden.runs.length, 1);
          await revealWindow();
          await waitForSnapshot((s) => project(s)?.state?.connected, "scheduled task reconnect");
          const task = await readTask();
          assert.equal(task.runs.length, 1);
          assert.equal(task.runs[0].status, "completed");
          assert.equal(task.runs[0].runId, hidden.runs[0].runId);
          const deleted = await schedules("delete", {
            requestId: randomUUID(),
            taskId,
            expectedRevision: task.revision,
          });
          assert.equal(deleted.status, "completed");
          await button("定时任务").click();
          await shot("08-tasks");
          checks.push("window close preserves one scheduled execution and its run history");
        },
      },
      mark,
    );
  }
  assert.deepEqual(errors, []);
  passed = true;
  console.log(JSON.stringify({ passed, scratch, checks }));
} catch (error) {
  failure = error.stack || error.message;
  await writeFile(join(scratch, "failure.txt"), failure);
  console.error("GUI failure:", failure);
  console.error("renderer errors", errors);
  if (page && !page.isClosed())
    console.error(
      await page
        .locator("body")
        .innerText()
        .catch(() => ""),
    );
  await shot("failure").catch(() => {});
  if (page && !page.isClosed())
    await state()
      .then((snapshot) =>
        writeFile(join(scratch, "failure-state.json"), JSON.stringify(snapshot, null, 2)),
      )
      .catch(() => {});
  if (terminalMode && page && !page.isClosed()) {
    const attempts = await page
      .evaluate(() =>
        Object.keys(localStorage)
          .filter((key) => key.startsWith("areal-gui:terminal-create:"))
          .map((key) => {
            const value = JSON.parse(localStorage.getItem(key));
            return { key, requestId: value.requestId, state: value.state };
          }),
      )
      .catch(() => []);
    await writeFile(
      join(scratch, "terminal-failure-attempts.json"),
      JSON.stringify(attempts, null, 2),
    );
  }
  throw error;
} finally {
  if (terminalMode) {
    try {
      if (app) {
        await app.evaluate(({ dialog }) => {
          dialog.showMessageBox = async () => ({ response: 0 });
        });
        await closeSmokeApplication(app);
        app = null;
      }
    } catch (error) {
      passed = false;
      process.exitCode = 1;
      errors.push(`Terminal Electron cleanup: ${error.message}`);
    }
    await terminalObserver?.close().catch((error) => {
      passed = false;
      process.exitCode = 1;
      errors.push(`Terminal observer cleanup: ${error.message}`);
    });
    terminalHostClient?.close();
    try {
      const { HostClient } = require("@areal/client/node");
      const host = new HostClient();
      try {
        await host.connect(env.AREAL_HARNESS_SERVICE_HOME);
        if (terminalHostIdentity)
          assert.deepEqual(
            { hostId: host.hostId, generation: host.generation },
            terminalHostIdentity,
          );
        const descriptor = JSON.parse(
          await readFile(join(env.AREAL_HARNESS_SERVICE_HOME, "host/host.json"), "utf8"),
        );
        const originalServices = await services();
        const runtimePids = [];
        for (const item of originalServices) {
          const log = await readFile(item.logFile, "utf8").catch((error) => {
            if (error.code === "ENOENT") return "";
            throw error;
          });
          for (const match of log.matchAll(/\bPID:\s*(\d+)/g)) runtimePids.push(Number(match[1]));
        }
        const stop = await host.stop(randomUUID(), host.generation, "cancel");
        assert.equal(stop.state, "completed");
        assert.ok(stop.projects.every((item) => item.receipt?.state === "completed"));
        await writeFile(join(scratch, "terminal-final-stop.json"), JSON.stringify(stop, null, 2));
        for (const item of stop.projects) {
          const cleanup = JSON.parse(
            await readFile(
              join(env.AREAL_HARNESS_SERVICE_HOME, "services", item.serviceId, "cleanup.json"),
              "utf8",
            ),
          );
          assert.equal(cleanup.cleanupConfirmed, true);
          assert.equal(cleanup.identity.generation, item.serviceGeneration);
        }
        await waitForApplicationStop(originalServices);
        const pids = [
          ...new Set(
            [
              descriptor.pid,
              ...terminalHostPids,
              ...terminalElectronPids,
              ...runtimePids,
              ...originalServices.flatMap((item) => [item.hostPid, item.corePid]),
            ].filter((pid) => Number.isSafeInteger(pid) && pid > 1),
          ),
        ];
        await waitForSnapshotAfterQuit(
          () =>
            pids.every((pid) => {
              try {
                process.kill(pid, 0);
                return false;
              } catch (error) {
                if (error.code === "ESRCH") return true;
                throw error;
              }
            }),
          "recorded fixture PIDs exit",
        );
        await writeFile(
          join(scratch, "terminal-pids.json"),
          JSON.stringify(
            pids.map((pid) => ({ pid, absent: true })),
            null,
            2,
          ),
        );
      } finally {
        host.close();
      }
    } catch (error) {
      passed = false;
      process.exitCode = 1;
      errors.push(`Terminal cleanup: ${error.message}`);
      console.error("Terminal fixture cleanup:", error);
    }
    try {
      const entries = await cleanupSyntheticHostKeychain(env.AREAL_HARNESS_SERVICE_HOME, scratch);
      await writeFile(
        join(scratch, "terminal-keychain-cleanup.json"),
        JSON.stringify(entries, null, 2),
      );
    } catch (error) {
      passed = false;
      process.exitCode = 1;
      errors.push(`Terminal Keychain cleanup: ${error.message}`);
    }
  } else {
    try {
      const originalServices = (await services()).filter((item) => item.state !== "stopped");
      const originalHostRecord = await readFixtureHost(env);
      const metadata = app?.process();
      let quitFailed = false;
      try {
        await quit();
      } catch (error) {
        quitFailed = true;
        passed = false;
        process.exitCode = 1;
        errors.push(`Electron cleanup: ${error.message}`);
      }
      const descriptorStillPresent = await readFile(
        join(env.AREAL_HARNESS_SERVICE_HOME, "host/host.json"),
      )
        .then(() => true)
        .catch((error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        });
      const stopping = existsSync(join(env.AREAL_HARNESS_SERVICE_HOME, "host/stop.json"));
      if (descriptorStillPresent && !stopping) {
        const { hostId, generation } = originalHostRecord;
        await stopFixtureHost({ hostId, generation }, originalServices);
      } else {
        if (originalServices.length > 0) await waitForApplicationStop(originalServices);
        if (originalHostRecord?.pid)
          assert.throws(
            () => process.kill(originalHostRecord.pid, 0),
            (error) => error.code === "ESRCH",
            "the Desktop-owned Host exits with its application",
          );
      }
      if (metadata)
        assert.throws(
          () => process.kill(metadata.pid, 0),
          (error) => error.code === "ESRCH",
          "the original Electron process exits",
        );
      if (!quitFailed)
        checks.push(
          "application lifecycle cleanup leaves no live adapter or original Core service",
        );
    } catch (error) {
      console.error("Adapter fixture cleanup:", error.message);
      passed = false;
      process.exitCode = 1;
      errors.push(`Explicit safe stop failed: ${error.message}`);
    }
  }
  await stopBrowser?.();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  mark("through-cleanup", started);
  const sourceFiles = {};
  for (const path of execFileSync(
    "git",
    ["ls-files", "--modified", "--others", "--exclude-standard", "-z"],
    { cwd: root },
  )
    .toString()
    .split("\0")
    .filter(Boolean)) {
    sourceFiles[path] = await readFile(join(root, path)).then(
      (bytes) => createHash("sha256").update(bytes).digest("hex"),
      (failure) => {
        if (failure.code !== "ENOENT") throw failure;
        return null;
      },
    );
  }
  const diff = execFileSync("git", ["diff", "--binary", "HEAD"], {
    cwd: root,
    maxBuffer: 32 * 1024 * 1024,
  });
  await writeFile(
    join(scratch, "manifest.json"),
    JSON.stringify(
      {
        passed,
        commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }).toString().trim(),
        sourceFiles,
        binarySha256AtStart,
        binarySha256: createHash("sha256")
          .update(await readFile(binary))
          .digest("hex"),
        diffSha256: createHash("sha256").update(diff).digest("hex"),
        binary,
        controller: {
          node: process.version,
          executable: process.execPath,
          sha256: createHash("sha256")
            .update(await readFile(process.execPath))
            .digest("hex"),
        },
        platform: process.platform,
        arch: process.arch,
        runtime: "real Electron + real Rust Core/Runtime + deterministic local HTTP/SSE model",
        nativeDialogs: nativeI18nMode
          ? "initial project picker injected; archive/save/directory dialog options captured and canceled; OS appearance not verified"
          : "project picker and archive/quit confirmations injected",
        scenario: terminalMode
          ? "terminal-rust"
          : desktopSettingsMode
            ? "desktop-settings"
            : conversationProduction
              ? "conversation-production"
              : nativeI18nMode
                ? "native-dialog-i18n"
                : i18nMode
                  ? "settings-i18n"
                  : conversationStage2
                    ? "conversation-stage2"
                    : settingsMode
                      ? "settings-stage1"
                      : hostMode
                        ? "conversation-host"
                        : motionMode
                          ? "conversation-motion"
                          : journey
                            ? "conversation-journey"
                            : "migration",
        migrationSelection: terminalMode || journey ? undefined : selection,
        timings,
        scratch,
        frames: journey ? journey.frames() : frames,
        journeyEvents: journey && !nativeI18nMode ? "journey-events.json" : null,
        checks,
        errors,
        failure,
      },
      null,
      2,
    ),
  );
}
