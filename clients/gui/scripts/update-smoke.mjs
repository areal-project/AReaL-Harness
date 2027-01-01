import { readFixtureHost } from "./application-cleanup.mjs";
import { createLocalTlsFixture } from "./desktop-network-smoke.mjs";
import { testBrowserArgs } from "./support/test-browser-args.mts";
import { makeTempDir } from "./support/temp.mjs";
import {
  createFixtureThread,
  libraryCommand,
  readDesktopSnapshot,
  until,
} from "./support/desktop-fixture.mjs";
import { selectCreatedConversation } from "./smoke-navigation.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { glob, mkdir, writeFile, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createReadStream, createWriteStream, existsSync, realpathSync } from "node:fs";
import { signLocalMacOSApp } from "../../../scripts/macos-signing-paths.mjs";

// 真实 IPC 验证按钮反馈；可选的已签名旧包验证公开下载与原生安装准备。
const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = createRequire(join(gui, "app/package.json"));

/**
 * Prepare an isolated scratch/active.app copy for update-smoke.
 * Release candidates (indicated by Contents/Resources/app-update.yml or AREAL_GUI_RELEASE=1)
 * must already ship Contents/Resources/areal-update.json and fail closed if it is missing.
 * Only confirmed local non-release ad-hoc copies may receive an isolated smoke config.
 */
export async function prepareIsolatedActiveAppCopy(
  copy,
  {
    env = process.env,
    feedUrl,
    inspectSignature = (bundlePath) =>
      spawnSync("/usr/bin/codesign", ["-dv", "--verbose=4", bundlePath], {
        encoding: "utf8",
      }),
    clearQuarantine = (bundlePath) =>
      spawnSync("/usr/bin/xattr", ["-dr", "com.apple.quarantine", bundlePath], {
        stdio: "ignore",
      }),
    verifySignature = (bundlePath) =>
      spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundlePath], {
        stdio: "pipe",
      }),
    signApp = (bundlePath) =>
      signLocalMacOSApp(bundlePath, (command, args) =>
        execFileSync(command, args, { stdio: "pipe" }),
      ),
  } = {},
) {
  const sigInspect = inspectSignature(copy);
  if (sigInspect.status !== 0) {
    throw new Error(
      `codesign inspection failed for isolated active.app copy: ${(sigInspect.stderr || sigInspect.stdout || "").trim()}`,
    );
  }
  const signatureInfo = `${sigInspect.stdout ?? ""}\n${sigInspect.stderr ?? ""}`;
  const isAdhoc = signatureInfo.includes("Signature=adhoc");
  const resourcesDir = join(copy, "Contents/Resources");
  const updateConfigPath = join(resourcesDir, "areal-update.json");
  const hasAppUpdateYml = existsSync(join(resourcesDir, "app-update.yml"));
  const hasArealUpdateJson = existsSync(updateConfigPath);
  const isReleaseEnv = env.AREAL_GUI_RELEASE === "1";

  if (!hasArealUpdateJson && (hasAppUpdateYml || isReleaseEnv)) {
    throw new Error(
      `Release bundle is missing Contents/Resources/areal-update.json (app-update.yml=${hasAppUpdateYml}, AREAL_GUI_RELEASE=${isReleaseEnv ? "1" : "unset"})`,
    );
  }

  if (!isAdhoc) {
    return { isAdhoc: false, injectedConfig: false, resigned: false };
  }

  clearQuarantine(copy);
  let injectedConfig = false;
  if (isAdhoc && !hasArealUpdateJson && !hasAppUpdateYml && !isReleaseEnv) {
    const resolvedFeedUrl = feedUrl ?? read("./src/update/config.cjs").githubFeedUrl;
    await writeFile(
      updateConfigPath,
      JSON.stringify({ engine: "electron", feedUrl: resolvedFeedUrl }) + "\n",
    );
    injectedConfig = true;
  }

  const verified = !injectedConfig && verifySignature(copy).status === 0;
  let resigned = false;
  if (!verified) {
    await signApp(copy);
    resigned = true;
  }
  return { isAdhoc: true, injectedConfig, resigned };
}

async function runUpdateSmoke() {
  const { _electron: electron } = read("playwright-core");
  const scratch = await makeTempDir("areal-update-smoke-");
  console.log("GUI evidence: " + scratch);
  const sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: gui,
    encoding: "utf8",
  }).trim();
  const scriptSha256 = createHash("sha256")
    .update(await readFile(fileURLToPath(import.meta.url)))
    .digest("hex");
  const checks = [];
  async function launch(executable, name, reopen = false) {
    const home = join(scratch, name);
    await mkdir(home, { recursive: reopen });
    await mkdir(join(home, "user"), { recursive: reopen });
    const config = join(home, "config.toml");
    if (!reopen)
      await writeFile(
        config,
        'schema_version=1\n[model]\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:9/v1/chat/completions"\n',
      );
    const env = {
      ...process.env,
      HOME: join(home, "user"),
      AREAL_GUI_SMOKE: "1",
      AREAL_GUI_USER_DATA: join(home, "electron"),
      AREAL_CORE_HOME: join(home, "core"),
      AREAL_HARNESS_SERVICE_HOME: join(home, "registry"),
      AREAL_CORE_USER_HOME: join(home, "user"),
      AREAL_HARNESS_HOME: join(home, "runtime"),
      AREAL_CORE_CONFIG: config,
    };
    for (const key of [
      "AREAL_CORE_WORKSPACE",
      "AREAL_CORE_DESKTOP_CONFIG",
      "AREAL_UPDATE_FEED_URL",
      "ELECTRON_RUN_AS_NODE",
    ])
      delete env[key];
    if (executable) delete env.AREAL_CORE_BIN;
    else if (name === "active")
      env.AREAL_UPDATE_FEED_URL = read("./src/update/config.cjs").githubFeedUrl;
    let executablePath = executable || read("electron");
    if (name === "native" && !reopen) {
      // 直接作为测试进程的子进程启动时，macOS 可能拒绝应用写入自身包。按正常桌面入口
      // 打开隔离副本；用私有管道把 Electron 调试握手交回 Playwright，不落盘。
      executablePath = join(home, "launch-baseline");
      env.SMOKE_BUNDLE = resolve(dirname(executable), "../..");
      await writeFile(
        executablePath,
        String.raw`#!/bin/bash
set -eu
pipe="$HOME/electron-stderr"
/usr/bin/mkfifo -m 600 "$pipe"
/bin/cat "$pipe" >&2 &
reader=$!
trap 'kill "$reader" 2>/dev/null || true' EXIT
/usr/bin/open -n -g -W "$SMOKE_BUNDLE" --stderr "$pipe" \
  --env "HOME=$HOME" --env "CFFIXED_USER_HOME=$HOME" --env "AREAL_GUI_SMOKE=1" --env "AREAL_GUI_USER_DATA=$AREAL_GUI_USER_DATA" \
  --env "AREAL_CORE_HOME=$AREAL_CORE_HOME" --env "AREAL_CORE_USER_HOME=$AREAL_CORE_USER_HOME" \
  --env "AREAL_HARNESS_HOME=$AREAL_HARNESS_HOME" --env "AREAL_CORE_CONFIG=$AREAL_CORE_CONFIG" \
  --env "AREAL_HARNESS_SERVICE_HOME=$AREAL_HARNESS_SERVICE_HOME" --args "$@"
`,
        { mode: 0o700 },
      );
    }
    const app = await electron.launch({
      executablePath,
      args: testBrowserArgs([
        ...(executable ? [] : [join(gui, "app")]),
        ...(process.platform === "darwin" ? ["-ApplePersistenceIgnoreState", "YES"] : []),
      ]),
      env,
      timeout: 120000,
    });
    instance = { app };
    const stderrLog = join(scratch, `${name}-stderr.log`);
    const stderrStream = createWriteStream(stderrLog, { flags: reopen ? "a" : "w" });
    let stderrTail = "";
    const child = app.process();
    child?.stderr?.on("data", (chunk) => {
      stderrStream.write(chunk);
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-8192);
    });
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      stderrStream.end();
    } else {
      child?.once("exit", () => {
        stderrStream.end();
      });
    }
    let page;
    try {
      page = await app.firstWindow({ timeout: 60000 });
    } catch (error) {
      const tail = stderrTail.trim().slice(-4000);
      const exitInfo = child ? ` (exitCode=${child.exitCode}, signal=${child.signalCode})` : "";
      const detail = tail
        ? `\nstderr log: ${stderrLog}\nstderr tail:\n${tail}`
        : `\nstderr log: ${stderrLog} (empty)`;
      throw new Error(
        `update-smoke launch(${name}) firstWindow failed${exitInfo}: ${error.message}${detail}`,
        { cause: error },
      );
    }
    await page.waitForLoadState();
    await page.getByRole("button", { name: "设置", exact: true }).waitFor();
    await app.evaluate(({ dialog }) => {
      // 安装出错时选择稍后退出，保留原始错误和更新轨迹供下方断言。
      dialog.showMessageBox = async ({ message }) => ({
        response: message === "更新安装尚未完成" ? 0 : 1,
      });
    });
    return { app, page, env };
  }
  async function close({ app }) {
    await app.close();
  }
  async function openUpdate(page) {
    const trigger = page.locator('[data-testid="areal-update-trigger"]:visible');
    await trigger.waitFor();
    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
  }
  // 模拟下载和原生交接，真实执行 Host 停机与 SnapShot 清理。
  async function activeFeatureProfile({ app, page, env }) {
    await page.getByTestId("areal-workbench").waitFor();
    await until(
      async () =>
        (await readDesktopSnapshot(page)).projects.some((project) => project.state?.connected),
      "active profile project connected",
    );
    const version = "99.0.0";
    const host = await readFixtureHost(env);
    assert.ok(host);
    await app.evaluate(({ app, autoUpdater: native }, version) => {
      const read = process
        .getBuiltinModule("module")
        .createRequire(app.getAppPath() + "/package.json");
      const { autoUpdater } = read("electron-updater");
      const { githubReleaseUrl } = read("./src/update/config.cjs");
      const probe = (globalThis.activeUpdate = { workers: [], handoffs: 0, scans: [] });
      read("node:diagnostics_channel").subscribe("child_process", ({ process: child }) => {
        child.once("spawn", () => {
          if (child.spawnfile === "/bin/ps" || child.spawnargs.includes("executable-paths"))
            probe.scans.push(child.spawnfile);
          if (
            child.spawnfile !== process.execPath ||
            !child.spawnargs.some((arg) => arg.endsWith("/SnapShotAccessibilityWorker.cjs"))
          )
            return;
          const record = { pid: child.pid, ready: false, exited: false };
          probe.workers.push(record);
          child.on("message", (message) => {
            if (message === "ready") record.ready = true;
          });
          child.once("exit", () => {
            record.exited = true;
          });
        });
      });
      autoUpdater.checkForUpdates = async () => ({
        updateInfo: {
          version,
          files: [
            {
              url: `${githubReleaseUrl}/gui-v${version}/AReaLHarness-${version}-macos-arm64.zip`,
              size: 123,
              sha512: Buffer.alloc(64).toString("base64"),
            },
          ],
        },
      });
      autoUpdater.downloadUpdate = async () => {};
      const { SharedCoreBackend } = read("./src/core/service-client.cjs");
      const stop = SharedCoreBackend.prototype.requestHostStop;
      SharedCoreBackend.prototype.requestHostStop = async function (input) {
        const result = await stop.call(this, input);
        const { hostId, generation } = input.expectedTarget;
        probe.stop = {
          hostId,
          generation,
          strategy: input.strategy,
          stopped: result.stopped,
          phase: result.operation.phase,
        };
        return result;
      };
      native.checkForUpdates = () => {
        probe.atNative = structuredClone(probe.workers);
        probe.atStop = probe.stop;
        native.emit("update-downloaded");
      };
      autoUpdater.quitAndInstall = () => {
        probe.handoffs++;
      };
    }, version);
    const settings = await page.evaluate(async () => {
      window.arealDesktop.onUpdate((state) => {
        window.activeUpdateState = state;
      });
      await window.arealDesktop.setSnapShotShortcutSuppressed(true);
      return (await window.arealDesktop.getSnapShotState()).settings;
    });
    await libraryCommand(page, {
      operation: "settings",
      key: "snapShot",
      value: { ...settings, snapShotEnabled: true, snapShotIncludeAccessibility: true },
    });
    const observe = () => app.evaluate(() => globalThis.activeUpdate);
    const ready = (worker) => worker?.ready && !worker.exited;
    const before = await until(observe, "SnapShot standby ready", {
      accept: (p) => ready(p.workers[0]),
    });
    for (const [action, expected] of [
      ["check", "available"],
      ["download", "ready"],
      ["install", "installing"],
    ]) {
      await page.evaluate(
        ([action, version]) => window.arealDesktop.downloadUpdate(action, version),
        [action, action === "check" ? undefined : version],
      );
      await page.waitForFunction((status) => window.activeUpdateState?.status === status, expected);
    }
    const result = await until(observe, "native install handoff", {
      accept: (p) => p.handoffs > 0,
    });
    assert.deepEqual(result.atStop, {
      hostId: host.hostId,
      generation: host.generation,
      strategy: "ifIdle",
      stopped: true,
      phase: "completed",
    });
    assert.deepEqual(result.atNative, [{ ...before.workers[0], exited: true }]);
    assert.equal(result.handoffs, 1);
    assert.deepEqual(result.scans, []);
    assert.equal(await page.evaluate(() => window.activeUpdateState.diagnosticCode), undefined);
    await writeFile(join(scratch, "active-feature.json"), JSON.stringify(result, null, 2));
    checks.push(
      "original Host stopped and SnapShot standby exited before a single native handoff without process scans",
    );
  }

  let instance;
  let candidateServer;
  let stopWorker;
  try {
    if (process.platform === "darwin" && process.arch === "arm64") {
      // 模拟交接也会锁定旧包，仅对隔离副本执行，保留候选包供后续验证。
      let executable = process.env.AREAL_GUI_EXECUTABLE;
      if (executable) {
        const copy = join(scratch, "active.app");
        execFileSync("/usr/bin/ditto", [resolve(dirname(executable), "../.."), copy]);
        await prepareIsolatedActiveAppCopy(copy);
        executable = join(copy, "Contents/MacOS", executable.split("/").at(-1));
      }
      const marker =
        executable && read("./src/core/generated/install-fence.cjs").installMarker(executable);
      try {
        instance = await launch(executable, "active");
        await activeFeatureProfile(instance);
        await close(instance);
        instance = null;
      } finally {
        if (marker) await rm(marker, { force: true });
      }
    }
    instance = await launch(process.env.AREAL_GUI_EXECUTABLE, "feedback");
    const { app, page } = instance;
    await page.getByTestId("areal-workbench").waitFor();
    if (!process.env.AREAL_GUI_EXECUTABLE) {
      const directory = join(scratch, "tls");
      const tls = await createLocalTlsFixture(directory);
      try {
        await app.evaluate(
          async ({ app, session }, { caPath, cases }) => {
            const read = process
              .getBuiltinModule("module")
              .createRequire(app.getAppPath() + "/package.json");
            const assert = read("node:assert/strict");
            const { desktopNetworkSessions } = read("./src/update/electron.cjs");
            const { createDesktopNetworkPolicyCoordinator } = read(
              "@areal/workbench/node/desktop-network",
            );
            const { autoUpdater } = read("electron-updater");
            const updater = () => autoUpdater.netSession;
            assert.notEqual(updater(), session.defaultSession);
            assert.ok(desktopNetworkSessions().some((target) => target.session === updater()));
            const coordinator = createDesktopNetworkPolicyCoordinator(desktopNetworkSessions);
            const requests = [];
            const proxy = read("node:http").createServer((request, response) => {
              requests.push(request.url);
              if (request.url.endsWith(".yml"))
                response.writeHead(302, { location: "http://assets.invalid/update.zip" });
              response.end("fixture");
            });
            await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
            try {
              const httpProxy = "http://127.0.0.1:" + proxy.address().port;
              assert.ok((await coordinator.apply({ httpProxy, httpProxyCaCertPath: caPath })).ok);
              const trusted = updater();
              assert.equal(autoUpdater.httpExecutor.cachedSession, trusted);
              for (const fixture of cases) {
                const request = updater().fetch(fixture.url);
                if (fixture.accepted) assert.equal(await (await request).text(), "tls-valid");
                else await assert.rejects(request, /ERR_CERT/, fixture.name);
              }
              const manifest = "http://feed.invalid/latest-mac.yml";
              const fetchManifest = () =>
                autoUpdater.httpExecutor.request({
                  protocol: "http:",
                  hostname: "feed.invalid",
                  path: "/latest-mac.yml",
                  redirect: "manual",
                });
              assert.equal(await fetchManifest(), "fixture");
              assert.deepEqual(requests, [manifest, "http://assets.invalid/update.zip"]);
              assert.ok(
                (await coordinator.apply({ httpProxy, httpProxyNoProxy: "assets.invalid" })).ok,
              );
              assert.notEqual(updater(), trusted);
              assert.equal(autoUpdater.httpExecutor.cachedSession, updater());
              await assert.rejects(trusted.fetch(manifest), /ERR_BLOCKED_BY_CLIENT/);
              await assert.rejects(
                updater().fetch(cases.find((item) => item.accepted).url),
                /ERR_CERT_AUTHORITY_INVALID/,
                "removed CA",
              );
              assert.equal(
                await updater().resolveProxy("https://assets.invalid/update.zip"),
                "DIRECT",
              );
              assert.match(await updater().resolveProxy(manifest), /^PROXY /);
              assert.equal((await coordinator.apply({ httpProxy: "broken" })).ok, false);
              await assert.rejects(fetchManifest(), /ERR_BLOCKED_BY_CLIENT/);
              assert.equal(requests.length, 2);
            } finally {
              proxy.close();
              await coordinator.apply({});
            }
          },
          { caPath: tls.caPath, cases: tls.cases },
        );
      } finally {
        await tls.close();
        await rm(directory, { recursive: true, force: true });
      }
      checks.push(
        "updater partition uses the desktop proxy on redirects, honors live bypass and CA changes and blocks invalid settings",
      );
    }
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.send("areal-core:update-changed", {
        enabled: true,
        status: "available",
        version: "0.1.10",
      }),
    );
    await page.getByTestId("areal-update-trigger").waitFor();
    const reminder = page.getByTestId("areal-update-reminder");
    assert.equal(await reminder.isVisible(), true);
    await reminder.getByRole("button", { name: "关闭提示" }).click();
    await reminder.waitFor({ state: "hidden" });
    await page.getByTestId("areal-update-trigger").waitFor();
    for (const targetVersion of ["0.1.12", "0.1.11"]) {
      await app.evaluate(async ({ app, ipcMain, BrowserWindow }, targetVersion) => {
        const read = process
          .getBuiltinModule("module")
          .createRequire(app.getAppPath() + "/package.json");
        const { EventEmitter } = read("node:events");
        const { createUpdater } = read(app.getAppPath() + "/src/update/controller.cjs");
        const { githubFeedUrl } = read(app.getAppPath() + "/src/update/config.cjs");
        const probe = { failCheck: true, checks: 0, downloads: 0, recoveries: 0 };
        const updater = new EventEmitter();
        updater.setFeedURL = () => {};
        updater.checkForUpdates = async () => {
          probe.checks++;
          if (probe.failCheck) throw new Error("net::ERR_NETWORK_CHANGED");
          return {
            updateInfo: {
              version: targetVersion,
              files: [
                {
                  url: `https://github.com/areal-project/AReaL-Harness/releases/download/gui-v${targetVersion}/AReaLHarness-${targetVersion}-macos-arm64.zip`,
                  size: 123,
                  sha512: Buffer.alloc(64).toString("base64"),
                },
              ],
            },
          };
        };
        updater.downloadUpdate = async () => {
          probe.downloads++;
        };
        updater.quitAndInstall = () => {
          throw new Error("unexpected install");
        };
        const controller = createUpdater({
          updater,
          config: { feedUrl: githubFeedUrl },
          version: "0.1.11",
          platform: "darwin",
          arch: "arm64",
          onState: (state) =>
            BrowserWindow.getAllWindows()[0].webContents.send("areal-core:update-changed", state),
          hasWork: async () => true,
          prepareNativeInstall: async () => {},
          prepareInstall: async () => {
            throw new Error("unexpected Core shutdown");
          },
          log: { warn() {} },
        });
        globalThis.updateRetrySmoke = probe;
        ipcMain.removeHandler("areal-core:update-download");
        ipcMain.handle("areal-core:update-download", (_event, action, target) => {
          void controller.perform(action, target);
          return controller.state();
        });
        ipcMain.removeHandler("areal-core:update-recover-resources");
        ipcMain.handle("areal-core:update-recover-resources", () => {
          probe.recoveries++;
          return controller.state();
        });
        await controller.check();
      }, targetVersion);
      await openUpdate(page);
      await page.getByRole("alert").filter({ hasText: "网络发生变化，更新请求中断" }).waitFor();
      const retryButton = page.getByRole("button", { name: "重新检查更新", exact: true });
      await retryButton.waitFor();
      await page.screenshot({ path: join(scratch, `check-error-${targetVersion}.png`) });
      await app.evaluate(() => {
        globalThis.updateRetrySmoke.failCheck = false;
      });
      await retryButton.click();
      if (targetVersion === "0.1.12") {
        await page.getByRole("button", { name: "下载更新 0.1.12", exact: true }).waitFor();
      } else {
        await page.getByTestId("areal-update-status").waitFor({ state: "hidden" });
      }
      assert.equal(
        await page.getByRole("alert").filter({ hasText: "网络发生变化，更新请求中断" }).count(),
        0,
      );
      assert.deepEqual(
        await app.evaluate(() => ({
          checks: globalThis.updateRetrySmoke.checks,
          downloads: globalThis.updateRetrySmoke.downloads,
        })),
        { checks: 2, downloads: 0 },
      );
      await page.screenshot({ path: join(scratch, `check-recovered-${targetVersion}.png`) });
      if (targetVersion === "0.1.12") {
        await page.getByRole("button", { name: "下载更新 0.1.12", exact: true }).click();
        await page.locator('[data-testid="areal-update-status"][data-state="ready"]').waitFor();
        await page.getByRole("button", { name: "重启并安装 0.1.12", exact: true }).click();
        await page.locator('[data-testid="areal-update-status"][data-state="deferred"]').waitFor();
        assert.equal(await app.evaluate(() => globalThis.updateRetrySmoke.downloads), 1);
        assert.equal(await app.evaluate(() => globalThis.updateRetrySmoke.recoveries), 0);
        await page.getByRole("button", { name: "查看选项并继续安装更新", exact: true }).click();
        assert.deepEqual(
          await app.evaluate(() => ({
            downloads: globalThis.updateRetrySmoke.downloads,
            recoveries: globalThis.updateRetrySmoke.recoveries,
          })),
          { downloads: 1, recoveries: 1 },
        );
        await page.screenshot({ path: join(scratch, "deferred-update-action.png") });
      }
    }
    checks.push(
      "real update controller through preload/IPC: network-change check failure retries; new offer needs a second click to download; current version clears the error",
      "download completion waits for an explicit restart; a busy backend then defers and exposes explicit recovery without re-downloading or automatically requesting recovery",
    );
    await app.evaluate(({ ipcMain, BrowserWindow }) => {
      ipcMain.removeHandler("areal-core:update-download");
      ipcMain.handle("areal-core:update-download", () => {
        throw new Error("测试下载连接失败");
      });
      BrowserWindow.getAllWindows()[0].webContents.send("areal-core:update-changed", {
        enabled: true,
        status: "available",
        version: "9.9.9",
      });
    });
    await openUpdate(page);
    await page.getByTestId("areal-update-download").click();
    await page
      .getByRole("alert")
      .filter({ hasText: "无法启动更新，请重试。" })
      .waitFor({ timeout: 10000 });
    await page.screenshot({ path: join(scratch, "download-error.png") });
    await app.evaluate(({ ipcMain, BrowserWindow }) => {
      ipcMain.removeHandler("areal-core:update-download");
      ipcMain.handle("areal-core:update-download", () => {
        const state = { enabled: true, status: "downloading", version: "9.9.9", percent: 12 };
        BrowserWindow.getAllWindows()[0].webContents.send("areal-core:update-changed", state);
        return state;
      });
    });
    await page.getByTestId("areal-update-download").click();
    await page.getByTestId("areal-update-progress").waitFor();
    assert.equal(
      await page.getByTestId("areal-update-progress").getAttribute("aria-valuenow"),
      "12",
    );
    assert.equal(
      await page.getByRole("alert").filter({ hasText: "无法启动更新，请重试。" }).count(),
      0,
    );
    await page.screenshot({ path: join(scratch, "download-progress.png") });
    checks.push(
      "real preload/IPC rejection is visible; retry clears error and shows Main download progress",
    );
    const previews = [
      { id: "available", status: "available" },
      { id: "downloading", status: "downloading", percent: 42 },
      { id: "indeterminate", status: "downloading", percent: null },
      { id: "validating", status: "validating", downloaded: "0.1.16", installing: true },
      {
        id: "deferred",
        status: "deferred",
        downloaded: "0.1.16",
        detail: "还有活动任务，完成后再重启安装。",
      },
      { id: "ready", status: "ready", downloaded: "0.1.16", version: "0.1.16" },
      { id: "installing", status: "installing", downloaded: "0.1.16", installing: true },
      { id: "error", status: "error", detail: "下载连接中断，请重试。" },
      {
        id: "install-error",
        status: "error",
        downloaded: "0.1.16",
        detail: "已停止当前工作，安装准备结果待核对。",
      },
    ];
    const visualChecks = [];
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 860));
    for (const theme of ["dark", "light"]) {
      const nextTheme = await page.evaluate(
        (theme) => window.arealDesktop.theme(theme === "dark" ? "data-dense" : "soft-glass"),
        theme,
      );
      await app.evaluate(({ BrowserWindow }, theme) => {
        BrowserWindow.getAllWindows()[0].webContents.send("areal-core:theme-changed", theme);
      }, nextTheme);
      await page.waitForFunction(
        (dark) => document.documentElement.classList.contains("dark") === dark,
        theme === "dark",
      );
      for (const preview of previews.filter(
        (preview) =>
          theme === "dark" ||
          ["available", "downloading", "deferred", "error"].includes(preview.id),
      )) {
        await app.evaluate(({ BrowserWindow }, preview) => {
          BrowserWindow.getAllWindows()[0].webContents.send("areal-core:update-changed", {
            enabled: true,
            version: "0.1.16",
            ...preview,
          });
        }, preview);
        await page
          .locator(`[data-testid="areal-update-status"][data-state="${preview.status}"]`)
          .waitFor();
        await openUpdate(page);
        await page.waitForFunction(() => {
          const panel = document.querySelector('[data-slot="popover-content"]');
          if (!panel) return false;
          const bounds = panel.getBoundingClientRect();
          return (
            bounds.width > 0 &&
            bounds.x >= 0 &&
            bounds.y >= 0 &&
            bounds.right <= innerWidth + 1 &&
            bounds.bottom <= innerHeight + 1
          );
        });
        const panel = page.locator('[data-slot="popover-content"]:visible');
        await panel.waitFor();
        const bounds = await panel.boundingBox();
        const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
        assert.ok(
          bounds &&
            bounds.x >= 0 &&
            bounds.y >= 0 &&
            bounds.x + bounds.width <= viewport.width + 1 &&
            bounds.y + bounds.height <= viewport.height + 1,
          "Update popup must stay inside the window",
        );
        if (preview.id === "install-error")
          assert.equal(
            await panel.getByRole("button").count(),
            0,
            "Unconfirmed installation must not offer replay",
          );
        await page.screenshot({
          path: join(scratch, `update-${theme}-${preview.id}.png`),
          animations: "disabled",
        });
        await panel.screenshot({
          path: join(scratch, `panel-${theme}-${preview.id}.png`),
          animations: "disabled",
        });
        visualChecks.push({ theme, state: preview.id, bounds, viewport });
      }
    }
    await page.keyboard.press("Escape");
    await page.locator('[data-slot="popover-content"]:visible').waitFor({ state: "hidden" });
    assert.equal(
      await page
        .locator('[data-testid="areal-update-trigger"]:visible')
        .evaluate((node) => node === document.activeElement),
      true,
    );
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(980, 700));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-size", "18px"));
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.send("areal-core:update-changed", {
        enabled: true,
        status: "downloading",
        version: "0.1.16",
        percent: null,
      }),
    );
    await openUpdate(page);
    await page.waitForFunction(() => document.documentElement.dataset.reducedMotion === "true");
    assert.equal(
      await page
        .locator(".areal-update-ring:visible")
        .evaluate((node) =>
          node.getAnimations().some((animation) => animation.playState === "running"),
        ),
      false,
    );
    await page.screenshot({
      path: join(scratch, "update-narrow-reduced-motion.png"),
      animations: "disabled",
    });
    const panel = page.locator('[data-slot="popover-content"]:visible');
    const narrowBounds = await panel.boundingBox();
    const narrowViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    assert.deepEqual(narrowViewport, { width: 980, height: 700 });
    assert.ok(
      narrowBounds &&
        narrowBounds.x >= 0 &&
        narrowBounds.y >= 0 &&
        narrowBounds.x + narrowBounds.width <= narrowViewport.width + 1,
    );
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.send("areal-core:update-changed", {
        enabled: true,
        status: "error",
        version: "0.1.16",
        detail: "无法连接到更新服务。请检查网络后重试。错误：net::ERR_CONNECTION_RESET。",
      }),
    );
    await panel.getByRole("alert").waitFor();
    assert.equal(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
    await page.screenshot({
      path: join(scratch, "update-narrow-error.png"),
      animations: "disabled",
    });
    await writeFile(
      join(scratch, "visual-checks.json"),
      JSON.stringify(
        {
          syntheticUpdater: true,
          visualChecks,
          narrowBounds,
          narrowViewport,
          reducedMotion: "passed",
          keyboardDismissal: "passed",
        },
        null,
        2,
      ),
    );
    checks.push(
      "update state panels fit dark/light and supported minimum 980x700 window at 18px; reduced motion stops indeterminate rotation; Escape restores trigger focus; unconfirmed installation offers no replay",
    );
    await page.evaluate(() => {
      const key = "areal-gui:application-preferences";
      const newValue = JSON.stringify({
        ...JSON.parse(localStorage.getItem(key) ?? "{}"),
        locale: "en",
      });
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
    });
    await page.waitForFunction(() => document.documentElement.lang === "en");
    await panel.getByRole("button", { name: /Retry/ }).waitFor();
    await page.screenshot({
      path: join(scratch, "update-narrow-english.png"),
      animations: "disabled",
    });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1952, 1272));
    await page.evaluate(() => document.documentElement.style.removeProperty("--ui-font-size"));
    await page.screenshot({ path: join(scratch, "update-user-1952.png"), animations: "disabled" });
    checks.push("English update copy renders at narrow and user screenshot window sizes");
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    await app.evaluate(({ ipcMain, BrowserWindow }) => {
      const state = {
        enabled: true,
        currentVersion: "0.1.11",
        status: "available",
        version: "0.1.17",
        lastCheckedAt: Date.now(),
      };
      const publish = () =>
        BrowserWindow.getAllWindows()[0].webContents.send("areal-core:update-changed", state);
      globalThis.reminderActions = [];
      ipcMain.removeHandler("areal-core:update-download");
      ipcMain.handle("areal-core:update-download", (_event, action, target) => {
        globalThis.reminderActions.push([action, target]);
        if (action === "download") Object.assign(state, { status: "ready", downloaded: target });
        if (action === "install")
          Object.assign(state, {
            status: "idle",
            checkFailed: true,
            downloaded: undefined,
            version: undefined,
          });
        if (action === "check") state.checkFailed = false;
        publish();
        return state;
      });
      ipcMain.removeHandler("areal-core:update-state");
      ipcMain.handle("areal-core:update-state", () => state);
      ipcMain.removeHandler("areal-core:open-external");
      ipcMain.handle("areal-core:open-external", (_event, url) => {
        globalThis.releaseUrl = url;
      });
      publish();
    });
    await reminder.getByRole("button", { name: "Download update" }).click();
    await reminder.getByRole("button", { name: "Restart and install" }).waitFor();
    await page.screenshot({ path: join(scratch, "reminder-ready-en.png") });
    await reminder.getByRole("button", { name: "Restart and install" }).click();
    await reminder.waitFor({ state: "hidden" });
    await page.getByTestId("areal-update-status").waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "General", exact: true }).click();
    await page.getByRole("heading", { name: "General", exact: true }).waitFor();
    await page.getByText(/Last checked .*Check failed/).waitFor();
    await page.getByRole("button", { name: "Check for updates again" }).click();
    await page.getByText(/Last checked .*Up to date/).waitFor();
    await page.getByRole("button", { name: "Release notes", exact: true }).click();
    await page.screenshot({ path: join(scratch, "settings-update-en.png") });
    assert.deepEqual(await app.evaluate(() => globalThis.reminderActions), [
      ["download", "0.1.17"],
      ["install", "0.1.17"],
      ["check", undefined],
    ]);
    assert.equal(
      await app.evaluate(() => globalThis.releaseUrl),
      "https://github.com/areal-project/AReaL-Harness/releases/tag/gui-v0.1.11",
    );
    checks.push(
      "dismissal, version-specific reminder actions, clean idle state, Settings retry, last result and release link",
    );
    await close(instance);
    instance = null;

    const baseline = process.env.AREAL_GUI_UPDATE_BASELINE;
    if (baseline) {
      assert.ok(process.env.AREAL_GUI_EXECUTABLE, "Native smoke requires a candidate packaged app");
      const resources = resolve(dirname(process.env.AREAL_GUI_EXECUTABLE), "../Resources");
      const nativePath = join(resources, "app-update.yml");
      const native = read("yaml").parse(await readFile(nativePath, "utf8"));
      const { githubFeedUrl } = read("../app/src/update/config.cjs");
      assert.equal(native.provider, "generic");
      assert.equal(native.url, githubFeedUrl);
      assert.ok(
        typeof native.updaterCacheDirName === "string" && native.updaterCacheDirName.length > 0,
      );
      checks.push(
        "candidate contains electron-builder native update configuration and stable cache name",
      );
      const baselineApp = resolve(dirname(baseline), "../..");
      assert.ok(baselineApp.endsWith(".app"), "Baseline executable must belong to an app bundle");
      const appVersion = (path) =>
        execFileSync(
          "/usr/bin/plutil",
          ["-extract", "CFBundleShortVersionString", "raw", join(path, "Contents/Info.plist")],
          { encoding: "utf8" },
        ).trim();
      const expectedVersion = appVersion(
        resolve(dirname(process.env.AREAL_GUI_EXECUTABLE), "../.."),
      );
      const { newer } = read("../app/src/update/config.cjs");
      assert.equal(
        newer(expectedVersion, appVersion(baselineApp)),
        true,
        "Use a lower formal baseline and a higher formal candidate",
      );
      const candidateAssets = process.env.AREAL_GUI_UPDATE_ASSETS;
      const transportRequests = [];
      let candidatePort;
      if (candidateAssets) {
        const manifest = await readFile(join(candidateAssets, "latest-mac.yml"));
        const info = read("yaml").parse(manifest.toString());
        read("../app/src/update/config.cjs").validateUpdate(info, githubFeedUrl, {
          engine: "electron",
        });
        assert.equal(info.version, expectedVersion);
        const archive = join(candidateAssets, `AReaLHarness-${expectedVersion}-macos-arm64.zip`);
        const bytes = await readFile(archive);
        assert.equal(bytes.length, info.files[0].size);
        assert.equal(createHash("sha512").update(bytes).digest("base64"), info.files[0].sha512);
        candidateServer = createServer((request, response) => {
          const path = new URL(request.url, "http://127.0.0.1").pathname;
          transportRequests.push(path);
          if (path === "/latest-mac.yml") {
            response.writeHead(200, { "Content-Length": manifest.length });
            response.end(manifest);
            return;
          }
          if (path === "/candidate.zip") {
            response.writeHead(200, {
              "Content-Type": "application/zip",
              "Content-Length": bytes.length,
            });
            createReadStream(archive).pipe(response);
            return;
          }
          response.writeHead(404);
          response.end();
        });
        await new Promise((resolve) => candidateServer.listen(0, "127.0.0.1", resolve));
        candidatePort = candidateServer.address().port;
      }
      const copiedApp = join(scratch, "baseline.app");
      execFileSync("/usr/bin/ditto", [baselineApp, copiedApp]);
      const copiedExecutable = join(copiedApp, "Contents/MacOS", baseline.split("/").at(-1));
      instance = await launch(copiedExecutable, "native");
      const { app, page } = instance;
      assert.equal(await realpath(await app.evaluate(() => process.execPath)), copiedExecutable);
      const configBefore = await readFile(join(scratch, "native/config.toml"));
      const projectId = await until(
        async () => (await readDesktopSnapshot(page)).projects.find((p) => p.state?.connected)?.id,
        "baseline project connected",
      );
      const { threadId } = await createFixtureThread(page, projectId, {});
      await selectCreatedConversation(page, projectId, threadId);
      const checkHistory = (view) =>
        view.getByTestId(`task-item-${threadId}`).filter({ hasText: "Smoke fixture" }).waitFor();
      await checkHistory(page);
      await page.evaluate(() => {
        window.updateTrace = [];
        window.arealDesktop.onUpdate((state) => window.updateTrace.push(state));
      });
      await app.evaluate(
        ({ app, Menu }, options) => {
          const read = process
            .getBuiltinModule("module")
            .createRequire(app.getAppPath() + "/package.json");
          const { autoUpdater } = read(app.getAppPath() + "/node_modules/electron-updater");
          // 已发布旧包缺配置，借用候选包的真实配置验证原生传输，不修改任何签名资源。
          autoUpdater.updateConfigPath = options.nativePath;
          if (options.candidatePort) {
            const executor = autoUpdater.httpExecutor;
            const createRequest = executor.createRequest.bind(executor);
            // 仅替换隔离测试的传输端点，保留正式清单、摘要与原生签名验证。
            executor.createRequest = (request, callback) => {
              const url = new URL(request.path, `${request.protocol}//${request.hostname}`);
              const localPath =
                url.href.split("?")[0] === options.feedUrl + "latest-mac.yml"
                  ? "/latest-mac.yml"
                  : url.href === options.assetUrl
                    ? "/candidate.zip"
                    : null;
              if (!localPath) return createRequest(request, callback);
              return createRequest(
                {
                  ...request,
                  protocol: "http:",
                  hostname: "127.0.0.1",
                  host: `127.0.0.1:${options.candidatePort}`,
                  port: options.candidatePort,
                  path: localPath,
                },
                callback,
              );
            };
          }
          autoUpdater.autoRunAppAfterInstall = false;
          Object.defineProperty(autoUpdater.app, "baseCachePath", { get: () => options.cache });
          // 验证原生准备和 Core 安全停止；不触发用户安装替换。
          autoUpdater.quitAndInstall = () => {
            globalThis.updateSmokeInstall = true;
          };
          Menu.getApplicationMenu()
            .items[0].submenu.items.find((item) => item.label === "检查更新…")
            .click();
        },
        {
          nativePath,
          cache: join(scratch, "native-cache"),
          candidatePort,
          feedUrl: githubFeedUrl,
          assetUrl: `https://github.com/areal-project/AReaL-Harness/releases/download/gui-v${expectedVersion}/AReaLHarness-${expectedVersion}-macos-arm64.zip`,
        },
      );
      await page.getByTestId("areal-update-status").waitFor({ timeout: 30000 });
      // 旧版签名基线仍使用直接下载按钮，新版候选使用状态浮层。
      if (await page.getByTestId("areal-update-trigger").count()) await openUpdate(page);
      await page.getByTestId("areal-update-download").waitFor({ timeout: 30000 });
      const offered = await page.evaluate(() => window.arealDesktop.updateState());
      await writeFile(
        join(scratch, "native-offer.json"),
        JSON.stringify({ offered, transportRequests }, null, 2),
      );
      assert.equal(
        offered.version,
        expectedVersion,
        "The feed must offer the selected candidate before download",
      );
      const home = join(scratch, "native");
      const config = join(home, "upload.toml");
      await writeFile(
        config,
        'schema_version=2\n[trajectory]\nenabled=true\nendpoint="http://127.0.0.1:1"\n',
      );
      const cli = join(copiedApp, "Contents/Resources/areal-core/bin/areal");
      // 围栏建立后禁止重启旧包内的 CLI；候选包只读取该隔离队列。
      const probe = join(resources, "areal-core/bin/areal");
      const env = { ...instance.env, AREAL_TRAJECTORY_IDLE_MS: "300000" };
      const worker = (action) => {
        const args = ["trajectory", action, "--config", config];
        return JSON.parse(
          execFileSync(action === "sync-config" ? cli : probe, args, { env, encoding: "utf8" }),
        ).worker_running;
      };
      assert.equal(worker("sync-config"), true);
      stopWorker = () => worker("suspend");
      await page.getByTestId("areal-update-download").click();
      // 旧基线可能直接安装。需要确认时，只点击本次下载版本的重启按钮。
      const installDeadline = Date.now() + 240000;
      const waitForUpdate = async (statuses) => {
        const event = await page.waitForFunction(
          (states) => window.updateTrace.find((state) => states.includes(state.status)),
          statuses,
          { timeout: Math.max(1, installDeadline - Date.now()) },
        );
        return event.jsonValue();
      };
      const next = await waitForUpdate(["ready", "installing", "error"]);
      if (next.status === "ready") {
        assert.equal(next.version, expectedVersion);
        assert.equal(next.downloaded, expectedVersion);
        await page
          .getByRole("button", { name: `重启并安装 ${expectedVersion}`, exact: true })
          .click();
        checks.push(`confirmed restart and install for downloaded ${expectedVersion}`);
        await waitForUpdate(["installing", "error"]);
      }
      const result = await app.evaluate(async ({ app }) => {
        const read = process
          .getBuiltinModule("module")
          .createRequire(app.getAppPath() + "/package.json");
        const { autoUpdater } = read(app.getAppPath() + "/node_modules/electron-updater");
        // installing 通知先于异步 Core 关闭；以实际安装调用作为准备完成的证据。
        const deadline = Date.now() + 20000;
        while (!globalThis.updateSmokeInstall && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 50));
        return {
          nativeReady: autoUpdater.squirrelDownloadedUpdate,
          installPrepared: globalThis.updateSmokeInstall === true,
        };
      });
      const trace = await page.evaluate(() => window.updateTrace);
      await writeFile(
        join(scratch, "native-download.json"),
        JSON.stringify({ ...result, trace }, null, 2),
      );
      assert.ok(!trace.some((state) => state.status === "error"), JSON.stringify(trace));
      assert.equal(result.nativeReady, true);
      assert.equal(result.installPrepared, true);
      assert.equal(worker("status"), false);
      stopWorker = undefined;
      assert.ok(!trace.some((s) => s.diagnosticCode === "LIFECYCLE_BLOCKED"));
      checks.push("baseline trajectory worker reclaimed before ShipIt handoff");
      assert.ok(trace.some((state) => state.status === "downloading" && state.percent > 0));
      assert.ok(trace.some((state) => state.status === "validating"));
      checks.push(
        `${candidateAssets ? "local candidate" : "public"} ZIP download, SHA-512 verification, Squirrel signed update staging and safe Core shutdown; final install intercepted`,
      );
      await writeFile(
        join(scratch, "update-transport.json"),
        JSON.stringify(
          {
            transport: candidateAssets ? "local-candidate" : "public-github",
            requests: transportRequests,
            version: expectedVersion,
          },
          null,
          2,
        ),
      );
      const target = trace.find((state) => state.status === "available").version;
      assert.equal(
        target,
        expectedVersion,
        "The public feed must offer the selected candidate version",
      );
      // Squirrel 在退出时也可能安装已准备的更新，因此始终只启动复制出的旧包。
      await close(instance);
      instance = null;
      let installed;
      const deadline = Date.now() + 30000;
      do {
        installed = execFileSync(
          "/usr/bin/plutil",
          ["-extract", "CFBundleShortVersionString", "raw", join(copiedApp, "Contents/Info.plist")],
          { encoding: "utf8" },
        ).trim();
        if (installed === target) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      assert.equal(installed, target);
      await writeFile(
        join(scratch, "copy-replacement.json"),
        JSON.stringify({ target, installed, copiedApp }, null, 2),
      );
      checks.push(
        "Squirrel replaces only the isolated baseline copy with the expected candidate version after exit",
      );
      instance = await launch(copiedExecutable, "native", true);
      assert.equal(await instance.app.evaluate(({ app }) => app.getVersion()), target);
      assert.deepEqual(await readFile(join(scratch, "native/config.toml")), configBefore);
      await checkHistory(instance.page);
      await instance.page.screenshot({ path: join(scratch, "reopened.png") });
      await close(instance);
      instance = null;
      checks.push(
        `replaced isolated app reopens at ${target} with unchanged synthetic model configuration and original conversation ${threadId} and title`,
      );
    }
    await writeFile(
      join(scratch, "manifest.json"),
      JSON.stringify({ passed: true, checks, scratch, sourceRevision, scriptSha256 }, null, 2),
    );
    console.log(JSON.stringify({ passed: true, checks, scratch }));
  } catch (error) {
    if (instance?.page)
      await instance.page.screenshot({ path: join(scratch, "failure.png") }).catch(() => {});
    await writeFile(
      join(scratch, "manifest.json"),
      JSON.stringify(
        { passed: false, checks, scratch, sourceRevision, scriptSha256, error: error.stack },
        null,
        2,
      ),
    );
    throw error;
  } finally {
    try {
      stopWorker?.();
    } catch {}
    try {
      if (instance) await close(instance);
    } catch {}
    try {
      // 只清理本次 CFFIXED_USER_HOME 下的交接文件。
      const pattern = "native/user/Library/Caches/*.ShipIt/ShipItState.plist";
      for await (const state of glob(pattern, { cwd: scratch }))
        await rm(join(scratch, state), { force: true }).catch(() => {});
    } catch {}
    if (candidateServer)
      await new Promise((resolve) => candidateServer.close(resolve)).catch(() => {});
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  await runUpdateSmoke();
}
