// 旅程脚本共用的现场：本地假模型、示例 Git 项目、隔离目录里的 Electron 与 Host、按临时目录认领的清理。
// 只有外部模型是假的；Host、后台、Core 都是真实构建产物，状态全在临时目录里，不碰本机真实数据。
import assert from "node:assert/strict";
import { launchTestChromium } from "./test-browser-launch.mjs";
import { testBrowserArgs } from "./test-browser-args.mts";
import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { makeTempDir } from "./temp.mjs";
import { recordToasts } from "../ux-checks.mjs";

const execFileAsync = promisify(execFile);

export const gui = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const require = createRequire(join(gui, "app/package.json"));
export const playwright = require("playwright-core");
export const coreBin = process.env.AREAL_CORE_BIN ?? resolve(gui, "../../target/debug/areal");
export const reply = "## 已添加 clamp\n\n在 `src/math.ts` 加了 `clamp`，并补了边界测试。";

/** 假模型：读文件 → 要联网的命令（触发审批）→ 最终回答。每条新用户消息重新走一遍。 */
export async function startModel() {
  const requests = [];
  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({ id: "ux", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const heldResponses = new Set();
  const model = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.url === "/vitest-version") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("5.0.5\n");
        return;
      }
      const request = JSON.parse(body || "{}");
      const messages = request.messages ?? [];
      const tools = (request.tools ?? []).map((tool) => tool.function?.name);
      const call = (id, name, args) =>
        chunk({
          tool_calls: [
            { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
          ],
        }) + chunk({}, "tool_calls");
      res.writeHead(200, { "content-type": "text/event-stream" });
      const lastUser = messages.map((message) => message.role).lastIndexOf("user");
      const userContent = messages[lastUser]?.content;
      const userText = Array.isArray(userContent)
        ? userContent
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("")
        : userContent;
      requests.push({ model: request.model ?? null, userText: userText ?? null });
      const toolResults = messages
        .slice(lastUser)
        .filter((message) => message.role === "tool").length;
      if (userText === "触发可取消的长任务") {
        res.write(chunk({ content: "正在处理长任务…" }));
        heldResponses.add(res);
        // 请求体读完也会触发 req.close。长任务必须保持流式响应，直到调用方取消或夹具关闭。
        res.once("close", () => heldResponses.delete(res));
        return;
      }
      if (userText === "切换模型后的引导消息")
        res.write(chunk({ content: "已使用新模型回复" }) + chunk({}, "stop"));
      else if (userText === "取消后的继续消息")
        res.write(chunk({ content: "取消后继续完成" }) + chunk({}, "stop"));
      else if (!request.stream || !tools.length)
        res.write(chunk({ content: "添加 clamp" }) + chunk({}, "stop"));
      else if (userText === "准备一处侧边审查改动")
        res.write(
          toolResults === 0
            ? call("side-review-create", "fs_create", {
                path: "src/side-review.ts",
                text: "export const sideReview = true;\n",
              })
            : chunk({ content: "侧边改动已就绪" }) + chunk({}, "stop"),
        );
      else if (toolResults === 0)
        res.write(
          call("r1", tools.find((name) => /fs_read|read_file/.test(name)) ?? "fs_read", {
            path: "src/math.ts",
          }),
        );
      else if (toolResults === 1)
        res.write(
          call("c1", "run_command", {
            argv: [
              "node",
              "-e",
              `fetch("http://127.0.0.1:${model.address().port}/vitest-version").then((r) => r.text()).then((text) => process.stdout.write(text))`,
            ],
            permissionRequest: { network: true, justification: "查询 vitest 版本用来补测试。" },
          }),
        );
      else res.write(chunk({ content: reply }) + chunk({}, "stop"));
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((ready) => model.listen(0, "127.0.0.1", ready));
  return {
    port: model.address().port,
    requests,
    advanceLongTask() {
      assert.equal(heldResponses.size, 1);
      const [response] = heldResponses;
      response.write(chunk({ content: "仍在执行" }));
    },
    close() {
      for (const res of heldResponses) if (!res.writableEnded) res.end();
      heldResponses.clear();
      model.closeAllConnections();
      model.close();
    },
  };
}

/** 无 Electron 窗口启动真实 Host、发布 GUI source 并挂接 Core 订阅，供共享 Web 旅程复用。 */
export async function startWebWorkbenchHost({
  binary = coreBin,
  env,
  legacyServiceHome,
  desktopConfig,
  defaultProfile,
}) {
  const source = {
    profile: env.AREAL_GUI_USER_DATA,
    coreHome: env.AREAL_CORE_HOME,
    legacyServiceHome:
      legacyServiceHome ?? join(env.AREAL_HARNESS_HOME || env.AREAL_HARNESS_SERVICE_HOME, "legacy"),
  };
  for (const dir of [
    env.AREAL_HARNESS_SERVICE_HOME,
    env.AREAL_HARNESS_HOME,
    source.profile,
    source.coreHome,
    source.legacyServiceHome,
  ].filter(Boolean)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  // 用隔离环境变量直接启动真实 Host 并开启本机 loopback Web 入口，不拉起 Electron。
  await execFileAsync(binary, ["web", "--json"], { env, timeout: 30_000 });
  const { GuiSourceSession } = require("@areal/client/desktop-source");
  const session = new GuiSourceSession({
    binary,
    home: env.AREAL_HARNESS_SERVICE_HOME,
    source,
    singletonHeld: true,
  });
  const resolvedDesktopConfig =
    desktopConfig ??
    env.AREAL_CORE_DESKTOP_CONFIG ??
    join(gui, "packages/workbench/assets/desktop-profile.json");
  const resolvedDefaultProfile =
    defaultProfile !== undefined
      ? defaultProfile
      : !desktopConfig && !env.AREAL_CORE_DESKTOP_CONFIG
        ? { id: "areal-standard", revision: "v2" }
        : undefined;
  try {
    await session.publish();
    const launch = await session.prepareNative(
      {
        binary,
        home: session.source.coreHome,
        guiProfile: session.source.profile,
        hostHome: env.AREAL_HARNESS_SERVICE_HOME,
        harnessHome: session.source.legacyServiceHome,
        userHome: env.AREAL_CORE_USER_HOME,
        configHome: env.AREAL_CORE_USER_HOME,
        config: env.AREAL_CORE_CONFIG,
        toolExtensions: env.AREAL_HARNESS_TOOL_EXTENSIONS,
        sandboxProfile: env.AREAL_CORE_SANDBOX_PROFILE,
        workgroupPolicy: env.AREAL_CORE_WORKGROUP_POLICY,
        workgroupToolchain: env.AREAL_CORE_WORKGROUP_TOOLCHAIN,
        desktopConfig: resolvedDesktopConfig,
        desktopProcesses: true,
        ...(resolvedDefaultProfile ? { defaultProfile: resolvedDefaultProfile } : {}),
      },
      env,
    );
    session.client.desktopCoreEvent = () => {};
    const { attachmentId } = await session.client.request("desktop.core.subscribe", {
      sourceId: session.sourceId,
      options: launch.options,
      environmentCredentials: launch.environmentCredentials,
    });
    if (!attachmentId) throw new Error("Failed to subscribe headless Web workbench source");
    const { port } = JSON.parse(
      await readFile(join(env.AREAL_HARNESS_SERVICE_HOME, "host/web-bind.json"), "utf8"),
    );
    const endpoint = JSON.parse(
      await readFile(join(env.AREAL_HARNESS_SERVICE_HOME, "host/endpoint.json"), "utf8"),
    );
    const WebSocket = require("ws");
    /** 无 Electron 时经本机 WebSocket 网关发起一次只读工作台 RPC（如 manage.read）。 */
    const gatewayRead = async (method, params = {}) => {
      const origin = "areal-ui://app";
      const ticket = await session.client.request("web.ticket", {
        origin,
        expectedGeneration: session.client.generation,
        profile: session.source.profile,
      });
      return await new Promise((resolveRequest, rejectRequest) => {
        const socket = new WebSocket(ticket.websocketUrl, { origin, followRedirects: false });
        let settled = false;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            socket.close();
          } catch {}
          fn(value);
        };
        const timer = setTimeout(
          () => finish(rejectRequest, new Error(`Gateway read timeout: ${method}`)),
          15_000,
        );
        socket.on("error", (error) => finish(rejectRequest, error));
        socket.on("close", () =>
          finish(rejectRequest, new Error(`Gateway read closed before reply: ${method}`)),
        );
        socket.on("open", () => {
          socket.send(
            JSON.stringify({
              version: 1,
              id: "1",
              method: "hello",
              params: {
                protocolVersions: [1],
                capabilities: ["gui-read-v1", "gui-write-v1", "persistedHistoryV1"],
                ticket: ticket.ticket,
                expectedGeneration: ticket.generation,
              },
            }),
          );
        });
        socket.on("message", (raw) => {
          let frame;
          try {
            frame = JSON.parse(String(raw));
          } catch (error) {
            finish(rejectRequest, error);
            return;
          }
          if (frame.id === "1") {
            if (frame.error) {
              finish(
                rejectRequest,
                new Error(frame.error.message || frame.error.code || "Host hello failed"),
              );
              return;
            }
            socket.send(
              JSON.stringify({
                version: 1,
                id: "2",
                method,
                params,
              }),
            );
            return;
          }
          if (frame.id === "2") {
            if (frame.error) {
              const detail = [frame.error.code, frame.error.message].filter(Boolean).join(": ");
              finish(rejectRequest, new Error(detail || `Gateway ${method} failed`));
            } else {
              finish(resolveRequest, frame.result);
            }
          }
        });
      });
    };
    const close = async () => {
      session.close();
    };
    return {
      env,
      port,
      origin: endpoint.origin,
      hostId: session.client.hostId,
      generation: session.client.generation,
      sourceId: session.sourceId,
      session,
      gatewayRead,
      close,
    };
  } catch (error) {
    session.close();
    throw error;
  }
}

export { callWorkbenchCommand } from "./desktop-fixture.mjs";

/** 启动无 Electron 真实 Host + Chromium 网页工作台并完成本机设备授权。 */
export async function launchWebWorkbenchBrowser({
  binary = coreBin,
  env,
  legacyServiceHome,
  desktopConfig,
  defaultProfile,
  viewport = { width: 1440, height: 960 },
  locale = "zh-CN",
  permissions,
  acceptDownloads,
  recordVideo,
  setupPage,
  waitForTestId = "areal-workbench",
  timeout = 120_000,
}) {
  const host = await startWebWorkbenchHost({
    binary,
    env,
    legacyServiceHome,
    desktopConfig,
    defaultProfile,
  });
  let browser;
  try {
    browser = await launchTestChromium();
  } catch (error) {
    await host.close();
    throw error;
  }
  let context;
  let page;
  const close = async () => {
    await browser.close().catch(() => {});
    await host.close().catch(() => {});
  };
  try {
    context = await browser.newContext({
      viewport,
      locale,
      ...(permissions ? { permissions } : {}),
      ...(acceptDownloads !== undefined ? { acceptDownloads } : {}),
      ...(recordVideo ? { recordVideo } : {}),
    });
    page = await context.newPage();
    page.setDefaultTimeout(20_000);
    if (setupPage) await setupPage(page, context, host);
    await approveWebWorkbench(page, host, waitForTestId, timeout, binary);
    return { browser, context, page, host, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function approveWebWorkbench(page, host, waitForTestId, timeout, binary = coreBin) {
  await page.goto(`${host.origin}/`);
  const pending = page.getByText(/areal host web approve [0-9a-f-]{36}/);
  await pending.waitFor({ timeout });
  const device = (await pending.innerText()).match(/approve ([0-9a-f-]{36})/)[1];
  await execFileAsync(
    binary,
    ["host", "web", "approve", device, "--scope", "observe,submit,approve,manage"],
    { env: host.env, timeout: 20_000 },
  );
  await page.getByText("检查批准状态").click();
  await page.getByTestId(waitForTestId).first().waitFor({ timeout });
}

// 配对网页没有调度权限。写入走本机桌面来源，回读走独立的桌面票据连接。
export async function verifyDesktopSchedule(page, host, objective) {
  await page.getByRole("button", { name: "定时任务", exact: true }).click();
  await page.getByText("当前连接不支持定时任务。请在桌面应用中管理。", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "新建定时任务", exact: true }).isDisabled(),
    true,
  );
  const schedule = {
    version: 1,
    rule: { kind: "once", at: Math.floor(Date.now() / 1000) + 3600 },
    misfire: { kind: "coalesce" },
    overlap: "skip",
  };
  const receipt = await host.session.client.request("schedules.create", {
    requestId: crypto.randomUUID(),
    expectedRevision: 0,
    scopeKind: "global_internal",
    title: objective,
    objective,
    schedule,
  });
  assert.equal(receipt.status, "completed");
  const { taskId } = receipt;
  assert.ok(taskId);
  const { tasks } = await host.gatewayRead("schedules.list");
  assert.ok(tasks.some((row) => row.taskId === taskId && row.objective === objective));
  const { task } = await host.gatewayRead("schedules.read", { taskId });
  assert.equal(task.taskId, taskId);
  assert.equal(task.objective, objective);
  assert.equal(task.scopeKind, "global_internal");
  assert.deepEqual(task.schedule, schedule);
  assert.deepEqual(task.runs, []);
  return task;
}

export async function submitProjectPath(page, path) {
  const folder = page
    .getByRole("dialog", { name: "打开项目" })
    .getByRole("textbox", { name: "项目文件夹完整路径" });
  await folder.fill(path);
  await folder.press("Enter");
}

/** 在网页工作台里通过路径提示框把示例项目加进侧边栏，再新建一个对话。 */
export async function openProjectInWeb(page, projectDir, projectName = "demo") {
  const categories = page.locator('button[aria-label="项目分类"]');
  if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
  await page.locator('button[aria-label="打开项目"]').click();
  const choice = page.getByRole("menuitem").first();
  if (await choice.isVisible().catch(() => false)) await choice.click();
  await submitProjectPath(page, projectDir);
  const create = page.locator(`button[aria-label="在项目 ${projectName} 中新建对话"]`);
  await create.waitFor({ timeout: 60_000 });
  await page.waitForFunction(
    (name) => {
      const button = document.querySelector(`button[aria-label="在项目 ${name} 中新建对话"]`);
      return button instanceof HTMLButtonElement && !button.disabled;
    },
    projectName,
    { timeout: 60_000 },
  );
  await create.click({ force: true });
}

/** 一个隔离现场：临时目录、示例项目、启动 Electron 所需的环境变量。 */
export async function createScene(prefix, { scratch: ownedRoot, baseEnv = process.env } = {}) {
  const scratch = ownedRoot ?? (await makeTempDir(prefix));
  const project = join(scratch, "demo");
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "README.md"), "# demo\n");
  await writeFile(
    join(project, "src/math.ts"),
    "export const add = (a: number, b: number) => a + b;\n",
  );
  execFileSync("git", ["init", "-q"], { cwd: project, env: baseEnv });
  execFileSync("git", ["add", "."], { cwd: project, env: baseEnv });
  execFileSync(
    "git",
    ["-c", "user.name=ux", "-c", "user.email=ux@example.invalid", "commit", "-qm", "init"],
    { cwd: project, env: baseEnv },
  );

  async function environment(name, modelPort, { extraModels = [] } = {}) {
    const root = join(scratch, name);
    await mkdir(join(root, "home"), { recursive: true });
    const config = join(root, "config.toml");
    const modelsToml = ["fixture", ...extraModels]
      .map((id) => `{id="${id}",enabled=true}`)
      .join(",");
    await writeFile(
      config,
      modelPort
        ? `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${modelPort}/v1/chat/completions"\nmodels=[${modelsToml}]\n`
        : "schema_version=1\n",
    );
    const env = {
      ...baseEnv,
      HOME: join(root, "home"),
      AREAL_GUI: "workbench",
      AREAL_BACKEND: "areal",
      AREAL_CORE_BIN: coreBin,
      AREAL_CORE_HOME: join(root, "core"),
      AREAL_CORE_USER_HOME: join(root, "home"),
      AREAL_HARNESS_HOME: join(root, "runtime"),
      AREAL_HARNESS_SERVICE_HOME: join(root, "registry"),
      AREAL_CORE_CONFIG: config,
      AREAL_GUI_USER_DATA: join(root, "electron"),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.AREAL_CORE_WORKSPACE;
    return env;
  }

  /** 无 Electron 窗口启动真实 Host、发布 GUI source 并挂接 Core 订阅，供共享 Web 旅程使用。 */
  async function launchWebWorkbench(name, modelPort, options) {
    const env = await environment(name, modelPort, options);
    return startWebWorkbenchHost({
      binary: coreBin,
      env,
      legacyServiceHome: join(scratch, name, "legacy"),
      desktopConfig: options?.desktopConfig,
      defaultProfile: options?.defaultProfile,
    });
  }

  /** 启动桌面窗口，等输入框出现；返回 Electron 应用、窗口与关闭方法。 */
  async function launchDesktop(name, modelPort, options) {
    const env = await environment(name, modelPort, options);
    const app = await playwright._electron.launch({
      executablePath: require("electron"),
      // Chromium 拒绝以 root 带沙箱启动；只在云端容器这类 root 环境关掉。
      args: testBrowserArgs([
        ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
        join(gui, "app"),
      ]),
      env,
      timeout: 120_000,
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(20_000);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));
    await page.getByTestId("chat-input").first().waitFor({ timeout: 90_000 });
    // 重载一次让提示记录先于界面装上，启动时冒出的提示也算在内。
    await app.context().addInitScript(recordToasts);
    await page.reload();
    await page.getByTestId("chat-input").first().waitFor({ timeout: 90_000 });
    // 后台退出可能等待保存或确认；限时关闭后强制结束这一个 Electron 进程。
    const close = async () => {
      const proc = app.process();
      await Promise.race([app.close(), new Promise((done) => setTimeout(done, 10_000))]);
      try {
        proc?.kill("SIGKILL");
      } catch {}
    };
    return { app, page, env, close };
  }

  // 杀掉 Electron 后，它拉起的后台进程可能还在；只按本次临时目录认领，不按名字匹配。
  async function stopLeftovers() {
    // macOS 没有可读的 /proc；先用本次现场自己的 Host 元数据发出一次
    // 有界停止，再由 Linux 的 PID 兜底清理 Core/Runtime 子进程。
    const hostFile = join(scratch, "web", "registry", "host", "host.json");
    const host = JSON.parse(await readFile(hostFile, "utf8").catch(() => "null"));
    if (host?.pid) {
      const env = await environment("web");
      try {
        execFileSync(coreBin, ["host", "stop", "--cancel", "--json"], {
          env,
          stdio: "ignore",
          timeout: 10_000,
        });
      } catch {
        // 进程可能已经退出；下面只处理仍由本现场认领的 PID。
      }
      try {
        process.kill(host.pid, "SIGKILL");
      } catch {}
    }
    if (process.platform !== "linux") return;
    const owned = (entry) => entry.startsWith("AREAL_") && entry.includes(`=${scratch}/`);
    // Host 与服务进程会互相拉起：先全部暂停再杀，直到一个不剩。
    for (let pass = 0; pass < 5; pass += 1) {
      const pids = [];
      for (const pid of await readdir("/proc").catch(() => [])) {
        if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
        const environ = await readFile(`/proc/${pid}/environ`, "utf8").catch(() => "");
        if (environ.split("\0").some(owned)) pids.push(Number(pid));
      }
      if (!pids.length) return;
      for (const signal of ["SIGSTOP", "SIGKILL"])
        for (const pid of pids)
          try {
            process.kill(pid, signal);
          } catch {}
    }
  }

  async function unlockTree(dir) {
    await chmod(dir, 0o700).catch(() => {});
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.isSymbolicLink()) continue;
      const target = join(dir, entry.name);
      if (entry.isDirectory()) await unlockTree(target);
    }
  }

  async function dispose() {
    await stopLeftovers();
    await unlockTree(scratch);
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }

  return { scratch, project, environment, launchDesktop, launchWebWorkbench, dispose };
}

/** 在桌面窗口里把示例项目加进侧边栏（替换系统文件选择框），再新建一个对话。 */
export async function openProjectInDesktop(app, page, project) {
  await app.evaluate(({ dialog }, root) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] });
  }, project);
  const categories = page.locator('button[aria-label="项目分类"]');
  if ((await categories.getAttribute("aria-expanded")) === "false") await categories.click();
  await page.locator('button[aria-label="打开项目"]').click();
  const choice = page.getByRole("menuitem").first();
  if (await choice.isVisible().catch(() => false)) await choice.click();
  await page
    .locator('button[aria-label="在项目 demo 中新建对话"]')
    .click({ force: true, timeout: 60_000 });
}

/** 项目连上、模型目录就绪前发送不可用，此时回车只会换行；等发送可用再交给调用方。 */
export function sendReady(page) {
  return page
    .locator('button[aria-label="发送"]:not([disabled])')
    .first()
    .waitFor({ timeout: 60_000 });
}

// 只响应当前观察到的审批。权威更新可能移除它，不能等待或点击下一张审批卡。
export async function denyPresentRecoveryApproval(button) {
  if (!button) return;
  try {
    if ((await button.isVisible()) && (await button.isEnabled())) await button.click();
  } catch (error) {
    if (
      !/Element is not attached to the DOM/i.test(error.message) ||
      (await button.evaluate((element) => element.isConnected))
    )
      throw error;
  } finally {
    await button.dispose();
  }
}
