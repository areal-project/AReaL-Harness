// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  applyDesktopSessionNetworkPolicySafe,
  createDesktopNetworkPolicyCoordinator,
  isLocalSafeUrl,
} = require("@areal/workbench/node/desktop-network");
const { WorkspaceNetworkPolicy } = require("./browser-network.cjs");
const { SharedBrowserProfile } = require("./shared-browser-profile.cjs");
const { isProvablyUnrelatedPsLine } = require("../update/package-users.cjs");
const { createUpdater } = require("../update/controller.cjs");
const { SharedCoreBackend } = require("./service-client.cjs");
const { BugReports } = require("./bug-reports.cjs");
/** @type {typeof import("./window-controller.js")} */
const { createWindowController } = require("./generated/window-controller.cjs");
/** @type {typeof import("./quit-coordinator.js")} */
const { createQuitCoordinator } = require("./generated/quit-coordinator.cjs");

test("applyDesktopSessionNetworkPolicySafe blocks external requests when CA file is missing and recovers without restart", async () => {
  /** @type {((details: {url:string}, respond: (r:{cancel:boolean})=>void)=>void)|null} */
  let handler = null;
  let closedCount = 0;
  const fakeSession = {
    async setProxy() {},
    async closeAllConnections() {
      closedCount++;
    },
    setCertificateVerifyProc() {},
    webRequest: {
      /** @param {unknown} _filter @param {((details: {url:string}, respond: (r:{cancel:boolean})=>void)=>void)|null} [listener] */
      onBeforeRequest(_filter, listener) {
        handler =
          typeof _filter === "function"
            ? /** @type {(details: {url:string}, respond: (r:{cancel:boolean})=>void)=>void} */ (
                _filter
              )
            : (listener ?? null);
      },
    },
  };
  const missingCa = path.join(os.tmpdir(), `nonexistent-ca-${Date.now()}.pem`);
  const failed = await applyDesktopSessionNetworkPolicySafe(/** @type {any} */ (fakeSession), {
    httpProxy: "http://127.0.0.1:7890",
    httpProxyCaCertPath: missingCa,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "ca_cert_invalid");
  assert.ok(closedCount >= 1);
  assert.ok(handler, "external request blocker must remain installed on CA failure");

  /** @param {string} url */
  const check = (url) => {
    let result = { cancel: false };
    assert.ok(handler);
    handler({ url }, (resp) => {
      result = resp;
    });
    return result.cancel;
  };
  assert.equal(check("https://example.com/api"), true, "external HTTPS must be blocked");
  assert.equal(check("http://external.test/"), true, "external HTTP must be blocked");
  assert.equal(check("areal-ui://app/index.html"), false, "local UI must stay allowed");
  assert.equal(
    check("http://127.0.0.1:43123/rpc"),
    false,
    "local loopback control must stay allowed",
  );

  // 用户在设置页清除无效 CA 后再次应用策略，应立即解除外连阻断。
  const recovered = await applyDesktopSessionNetworkPolicySafe(/** @type {any} */ (fakeSession), {
    httpProxy: "",
    httpProxyCaCertPath: "",
  });
  assert.equal(recovered.ok, true);
  assert.equal(handler, null, "external block must be cleared once policy succeeds");
});

test("WorkspaceNetworkPolicy composes externalNetworkBlocked with permits()", () => {
  const policy = new WorkspaceNetworkPolicy(
    () => [],
    () => false,
    () => true,
    () => null,
  );
  assert.equal(policy.permits({ url: "https://example.com/", resourceType: "mainFrame" }), true);
  policy.setExternalNetworkBlocked(true);
  assert.equal(policy.permits({ url: "https://example.com/", resourceType: "mainFrame" }), false);
  assert.equal(
    policy.permits({ url: "http://127.0.0.1:3000/doc", resourceType: "mainFrame" }),
    true,
  );
  policy.setExternalNetworkBlocked(false);
  assert.equal(policy.permits({ url: "https://example.com/", resourceType: "mainFrame" }), true);
  assert.equal(isLocalSafeUrl("http://localhost:8080/health"), true);
  assert.equal(isLocalSafeUrl("https://evil.example.com/"), false);
});

test("network policy coordinator serializes updates so a stale CA policy cannot reopen external traffic after a newer failure", async () => {
  /** @type {Array<{blocked:boolean}>} */
  const defaultState = [{ blocked: false }];
  let embeddedBlocked = false;
  /** @type {(() => void) | undefined} */
  let releaseFirstProxy;
  /** @type {(() => void) | undefined} */
  let notifyFirstProxyEntered;
  const firstProxyEntered = new Promise((resolve) => {
    notifyFirstProxyEntered = () => resolve(undefined);
  });
  let proxyCalls = 0;
  /** @param {(blocked: boolean) => void} onBlock */
  const makeSession = (onBlock) => ({
    async setProxy() {
      proxyCalls++;
      if (proxyCalls === 1) {
        notifyFirstProxyEntered?.();
        await new Promise((resolve) => {
          releaseFirstProxy = () => resolve(undefined);
        });
      }
    },
    async closeAllConnections() {},
    setCertificateVerifyProc() {},
    webRequest: {
      /** @param {unknown} _filter @param {unknown} [listener] */
      onBeforeRequest(_filter, listener) {
        onBlock(Boolean(listener || typeof _filter === "function"));
      },
    },
  });
  const defaultSession = makeSession((blocked) => {
    defaultState[0].blocked = blocked;
  });
  const embeddedSession = makeSession(() => {});
  /** @type {Array<{blocked:boolean,code:string|null}>} */
  const statuses = [];
  const coordinator = createDesktopNetworkPolicyCoordinator(
    () => [
      { session: /** @type {any} */ (defaultSession) },
      {
        session: /** @type {any} */ (embeddedSession),
        options: {
          onExternalBlockChange: (blocked) => {
            embeddedBlocked = blocked;
          },
        },
      },
    ],
    (status) => statuses.push({ blocked: status.blocked, code: status.code }),
  );
  const missingCa = path.join(os.tmpdir(), `missing-ca-race-${Date.now()}.pem`);
  const firstApply = coordinator.apply({ httpProxy: "" });
  await firstProxyEntered;
  const secondApply = coordinator.apply({ httpProxyCaCertPath: missingCa });
  // 第一笔仍在 pending 时，两路门禁必须已收紧。
  assert.equal(defaultState[0].blocked, true);
  assert.equal(embeddedBlocked, true);
  releaseFirstProxy?.();
  const [firstResult, secondResult] = await Promise.all([firstApply, secondApply]);
  assert.equal(firstResult.ok, false);
  assert.equal(secondResult.ok, false);
  assert.equal(secondResult.code, "ca_cert_invalid");
  // 旧调用完成后绝不能重新打开任一 Session 门禁。
  assert.equal(defaultState[0].blocked, true);
  assert.equal(embeddedBlocked, true);
  assert.equal(coordinator.snapshot().blocked, true);
  assert.equal(coordinator.snapshot().code, "ca_cert_invalid");

  // 配置文件不可读时保持降级拦截，直到显式重试传入有效配置才统一放行。
  const unreadable = await coordinator.apply({}, { configUnreadable: true });
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.code, "config_unreadable");
  assert.equal(defaultState[0].blocked, true);
  assert.equal(embeddedBlocked, true);

  const recovered = await coordinator.retry({ httpProxy: "", httpProxyCaCertPath: "" });
  assert.equal(recovered.ok, true);
  assert.equal(defaultState[0].blocked, false);
  assert.equal(embeddedBlocked, false);
  assert.equal(coordinator.snapshot().blocked, false);
  assert.ok(statuses.some((s) => s.code === "ca_cert_invalid"));
});

test("package-users re-queries unparseable ps lines for stat and canonical path before skipping", async () => {
  const bundle = "/Applications/AReaL Harness.app";
  const otherUid = (process.getuid?.() ?? 501) + 1000;
  // 其他 UID 通过别名运行共享应用包时绝不能仅凭 UID 不同而跳过。
  assert.equal(
    await isProvablyUnrelatedPsLine(
      `  123   1  ${otherUid}  malformed-date  /var/custom/my-alias`,
      bundle,
      async () => `  123   1  ${otherUid}  S  Thu Dec  3 10:00:00 2026 /var/custom/my-alias`,
      async () => `${bundle}/Contents/MacOS/AReaL Harness`,
    ),
    false,
  );
  // 真实解析路径位于应用包外时可安全跳过。
  assert.equal(
    await isProvablyUnrelatedPsLine(
      `  124   1  ${otherUid}  malformed-date  /usr/sbin/unrelated-daemon`,
      bundle,
      async () => `  124   1  ${otherUid}  S  Thu Dec  3 10:00:00 2026 /usr/sbin/unrelated-daemon`,
      async () => "/usr/sbin/unrelated-daemon",
    ),
    true,
  );
  // 依据真实 stat= 列确认为僵尸进程时可安全跳过。
  assert.equal(
    await isProvablyUnrelatedPsLine(
      `  456   1  ${process.getuid?.() ?? 501}  weird  (some-tool)`,
      bundle,
      async () =>
        `  456   1  ${process.getuid?.() ?? 501}  Z+  Thu Dec  3 10:00:00 2026 (some-tool)`,
      async () => null,
    ),
    true,
  );
  // 二次查询本身非正常退出（非 code===1）或无法解析 PID 时保守阻断。
  assert.equal(
    await isProvablyUnrelatedPsLine(
      `  789   1  ${process.getuid?.() ?? 501}  malformed`,
      bundle,
      async () => {
        throw Object.assign(new Error("ps failed"), { code: 2, stderr: "permission denied" });
      },
      async () => null,
    ),
    false,
  );
  assert.equal(await isProvablyUnrelatedPsLine("??? unparseable line ???", bundle), false);
});

test("corrupt service-control.json (including {}) blocks init, submitHostStop, and persistReferences without overwriting bytes", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "areal-control-corrupt-"));
  try {
    const userData = path.join(dir, "userData");
    const home = path.join(dir, "coreHome");
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    const controlPath = path.join(userData, "service-control.json");
    await fs.writeFile(controlPath, "{}");

    const backend = new SharedCoreBackend({
      app: /** @type {any} */ ({ getPath: () => userData, getVersion: () => "0.1.20" }),
      home,
      hostHome: path.join(dir, "hostHome"),
      onChange: () => {},
    });
    const read = await backend.readControl();
    assert.equal(read?.corruptControl, true);

    await backend.init({ automatic: true });
    assert.equal(backend.connectionState.state, "unavailable");
    assert.equal(await fs.readFile(controlPath, "utf8"), "{}");

    await assert.rejects(
      () => backend.submitHostStop("ifIdle"),
      (err) => Boolean(err && /** @type {any} */ (err).code === "CONTROL_CORRUPT"),
    );
    await assert.rejects(
      () => backend.persistReferences(),
      (err) => Boolean(err && /** @type {any} */ (err).code === "CONTROL_CORRUPT"),
    );
    assert.equal(await fs.readFile(controlPath, "utf8"), "{}");

    // 仅含 {"home":"/other"} 缺少合法结构的记录也必须判为损坏而非 foreignControl。
    await fs.writeFile(controlPath, JSON.stringify({ home: "/var/other-home" }));
    assert.equal((await backend.readControl())?.corruptControl, true);

    // 合法的他目录记录必须被识别为 foreignControl，且带引用的 persistReferences 不得覆盖原文件。
    const validForeign = JSON.stringify({ home: "/var/other-home", state: "stopped" });
    await fs.writeFile(controlPath, validForeign);
    assert.equal((await backend.readControl())?.foreignControl, true);
    backend.hostReferences.set("11111111-1111-4111-8111-111111111111", {
      kind: "stopHost",
      requestId: "11111111-1111-4111-8111-111111111111",
      home,
      hostId: "host-1",
      generation: "gen-1",
      strategy: "ifIdle",
    });
    await assert.rejects(
      () => backend.persistReferences(),
      (err) => Boolean(err && /** @type {any} */ (err).code === "CONTROL_FOREIGN"),
    );
    assert.equal(await fs.readFile(controlPath, "utf8"), validForeign);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("SharedBrowserProfile token-scoped host registration prevents slow old close from unregistering reopened host", () => {
  const profile = new SharedBrowserProfile();
  const host = {
    controlEndpoints: () => ["http://127.0.0.1:43123"],
    quiesce: async () => {},
  };
  const oldUnregister = profile.registerHost(host);
  const newUnregister = profile.registerHost(host);
  // 模拟旧关窗延迟结束调用旧令牌注销：新注册的 host 及其 controlEndpoints 必须保持有效。
  assert.equal(oldUnregister(), true);
  assert.equal(profile.hosts.has(host), true);
  assert.equal(profile.endpointProviders.has(host.controlEndpoints), true);
  assert.equal(newUnregister(), true);
  assert.equal(profile.hosts.has(host), false);
});

test("updater invokes dedicated recoverAfterInstallFailure instead of recoverInstall when prepareNativeInstall fails", async () => {
  let recoverInstallCalled = 0;
  let recoverAfterInstallFailureCalled = 0;
  /** @type {Record<string, (...args:any[])=>void>} */
  const listeners = {};
  const fakeUpdater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowDowngrade: true,
    allowPrerelease: true,
    setFeedURL() {},
    /** @param {string} event @param {(...args: any[]) => void} fn */
    on(event, fn) {
      listeners[event] = fn;
    },
    async checkForUpdates() {
      const asset =
        "https://github.com/areal-project/AReaL-Harness/releases/download/gui-v9.9.9/AReaLHarness-9.9.9-macos-arm64.zip";
      const sha512 = `${"A".repeat(86)}==`;
      return {
        updateInfo: {
          version: "9.9.9",
          path: asset,
          sha512,
          files: [{ url: asset, sha512, size: 1024 }],
        },
      };
    },
    async downloadUpdate() {},
    quitAndInstall() {},
  };
  const controller = createUpdater({
    updater: /** @type {any} */ (fakeUpdater),
    config: {
      feedUrl:
        "https://github.com/areal-project/AReaL-Harness/releases/download/gui-update-channel/",
      development: false,
    },
    version: "0.1.0",
    platform: "darwin",
    arch: "arm64",
    onState: () => {},
    hasWork: () => false,
    prepareInstall: async () => {},
    prepareNativeInstall: async () => {
      throw new Error("squirrel validate failed");
    },
    recoverInstall: async () => {
      recoverInstallCalled++;
    },
    recoverAfterInstallFailure: async () => {
      recoverAfterInstallFailureCalled++;
    },
    notify: async () => /** @type {any} */ ({ response: 1 }),
  });
  await controller.check(true);
  await controller.download();
  await controller.install();
  assert.equal(recoverInstallCalled, 0);
  assert.equal(recoverAfterInstallFailureCalled, 1);
});

test("BugReports.list skips a single corrupt JSON file while listing healthy reports", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "areal-bugreports-slice2-"));
  try {
    const validId = "11111111-1111-4111-8111-111111111111";
    const corruptId = "22222222-2222-4222-8222-222222222222";
    await fs.writeFile(
      path.join(dir, `${validId}.json`),
      JSON.stringify({
        schemaVersion: 1,
        id: validId,
        createdAt: "2026-12-03T10:00:00.000Z",
        state: "local-only",
        description: "healthy report",
        screenshots: [],
        diagnostics: null,
      }),
    );
    await fs.writeFile(path.join(dir, `${corruptId}.json`), "{corrupt json");
    const store = new BugReports({
      root: dir,
      collect: async () => /** @type {any} */ ({}),
      normalizeImage: (x) => x,
    });
    const listed = await store.command({ operation: "list" });
    assert.ok("reports" in listed && Array.isArray(listed.reports));
    assert.equal(listed.reports.length, 1);
    assert.equal(listed.reports[0].id, validId);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("window-controller settles initial load failure into recovery page and handles fixed recovery navigation in Main", async () => {
  const { EventEmitter } = require("node:events");
  /** @type {string[]} */
  const loadedUrls = [];
  let shownCount = 0;

  class FakeWindow extends EventEmitter {
    constructor() {
      super();
      this._destroyed = false;
      this._url = "";
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: "" },
        isDestroyed: () => this._destroyed,
        getURL: () => this._url,
        setWindowOpenHandler() {},
      });
    }
    isDestroyed() {
      return this._destroyed;
    }
    isMinimized() {
      return false;
    }
    show() {
      shownCount++;
      this.emit("show");
    }
    hide() {}
    focus() {}
    /** @param {string} url */
    async loadURL(url) {
      loadedUrls.push(url);
      if (url === "areal-ui://app/") {
        this.webContents.emit("did-fail-load", {}, -1, "ERR_FAILED", url, true);
        throw new Error("ERR_FAILED");
      }
      this._url = url;
      this.webContents.mainFrame = { url };
      this.webContents.emit("did-finish-load");
    }
  }
  FakeWindow.getAllWindows = () => [];

  const controller = createWindowController({
    BrowserWindow: /** @type {any} */ (FakeWindow),
    diagnostics: /** @type {any} */ ({ record() {} }),
    sendDesktopEvent() {},
    rendererUrl: "areal-ui://app/",
    isQuitting: () => false,
    isExitReady: () => false,
    hasActiveQuitPhase: () => false,
    shouldPreventUnload: () => false,
    onDidFailLoad: () => false,
  });

  // 首次导航失败（安装包未变）应切入离线恢复页并正常 resolve createWindow，绝不抛错到 app.exit(1)。
  const win = await controller.createWindow();
  assert.ok(win);
  assert.equal(shownCount, 1);
  assert.ok(loadedUrls.some((u) => u.startsWith("data:text/html")));

  // 恢复页点击“安全模式打开”由 Main 拦截 will-navigate 并导向固定目标，任意第三方 URL 保持拦截。
  let evilPrevented = false;
  win.webContents.emit(
    "will-navigate",
    {
      preventDefault() {
        evilPrevented = true;
      },
    },
    "https://evil.example.com/phish",
  );
  assert.equal(evilPrevented, true);
  assert.equal(loadedUrls.includes("https://evil.example.com/phish"), false);

  // 模拟关窗到后台再重开后，恢复页上的安全模式按钮依然由 Main 放行导航。
  win.emit("close", { preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.revealWindow({ checkBundle: false });

  let safePrevented = false;
  win.webContents.emit(
    "will-navigate",
    {
      preventDefault() {
        safePrevented = true;
      },
    },
    "areal-recovery://safe-mode",
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(safePrevented, true);
  assert.ok(loadedUrls.includes("areal-ui://app/?safeMode=1"));
});

test("window-controller keeps startup fallback timer alive across initial trusted did-navigate when present-ready never fires", async () => {
  const { EventEmitter } = require("node:events");
  /** @type {string[]} */
  const loadedUrls = [];
  let shownCount = 0;

  class HangingWindow extends EventEmitter {
    constructor() {
      super();
      this._destroyed = false;
      this._url = "";
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: "" },
        isDestroyed: () => this._destroyed,
        getURL: () => this._url,
        setWindowOpenHandler() {},
      });
    }
    isDestroyed() {
      return this._destroyed;
    }
    isMinimized() {
      return false;
    }
    show() {
      shownCount++;
      this.emit("show");
    }
    hide() {}
    focus() {}
    /** @param {string} url */
    async loadURL(url) {
      loadedUrls.push(url);
      this._url = url;
      this.webContents.mainFrame = { url };
      this.webContents.emit("did-navigate", {}, url);
      this.webContents.emit("did-finish-load");
    }
  }
  HangingWindow.getAllWindows = () => [];

  /** @type {Array<Record<string, unknown>>} */
  const recordedDiagnostics = [];
  const controller = createWindowController({
    BrowserWindow: /** @type {any} */ (HangingWindow),
    diagnostics: /** @type {any} */ ({
      /** @param {Record<string, unknown>} event */
      record(event) {
        recordedDiagnostics.push(event);
      },
    }),
    sendDesktopEvent() {},
    rendererUrl: "areal-ui://app/",
    startupFallbackMs: 40,
    isQuitting: () => false,
    isExitReady: () => false,
    hasActiveQuitPhase: () => false,
    shouldPreventUnload: () => false,
  });

  const win = await controller.createWindow();
  // 主文档 did-navigate + did-finish-load 后卡死未发 present-ready：超时后必须切入离线恢复页并 show()。
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(shownCount, 1);
  assert.equal(controller.isStartupPresented(), true);
  assert.ok(loadedUrls.some((u) => u.startsWith("data:text/html")));
  assert.ok(
    recordedDiagnostics.some(
      (event) =>
        event.type === "operation" &&
        event.name === "startup-degraded" &&
        event.outcome === "failed" &&
        event.code === "STARTUP_PRESENT_TIMEOUT",
    ),
  );

  // 可信主文档也可通过 areal-recovery://safe-mode 触发安全模式重载（不依赖 localStorage 写入）。
  await win.loadURL("areal-ui://app/");
  win.webContents.emit("will-navigate", { preventDefault() {} }, "areal-recovery://safe-mode");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(loadedUrls.includes("areal-ui://app/?safeMode=1"));
});

test("window-controller preserves ready-to-show across renderer crash recovery so hide and reveal still show the window", async () => {
  const { EventEmitter } = require("node:events");
  let visible = false;
  let shownCount = 0;

  class RecoverableWindow extends EventEmitter {
    constructor() {
      super();
      this._destroyed = false;
      this._url = "";
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: "" },
        isDestroyed: () => this._destroyed,
        getURL: () => this._url,
        setWindowOpenHandler() {},
      });
    }
    isDestroyed() {
      return this._destroyed;
    }
    isMinimized() {
      return false;
    }
    isVisible() {
      return visible;
    }
    show() {
      visible = true;
      shownCount++;
      this.emit("show");
    }
    hide() {
      visible = false;
    }
    focus() {}
    /** @param {string} url */
    async loadURL(url) {
      this._url = url;
      this.webContents.mainFrame = { url };
      this.webContents.emit("did-navigate", {}, url);
      this.webContents.emit("did-finish-load");
    }
  }
  RecoverableWindow.getAllWindows = () => [];

  const controller = createWindowController({
    BrowserWindow: /** @type {any} */ (RecoverableWindow),
    diagnostics: /** @type {any} */ ({ record() {} }),
    sendDesktopEvent() {},
    rendererUrl: "areal-ui://app/",
    isQuitting: () => false,
    isExitReady: () => false,
    hasActiveQuitPhase: () => false,
    shouldPreventUnload: () => false,
  });

  const win = await controller.createWindow();
  win.emit("ready-to-show");
  controller.markPresentReady();
  assert.equal(visible, true);
  assert.equal(shownCount, 1);

  // 渲染进程崩溃后自动安全模式重载；ready-to-show 在窗口生命周期内不会第二次触发。
  win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.markPresentReady();
  assert.equal(controller.isStartupPresented(), true);

  // 崩溃恢复后隐藏再激活，窗口必须能够重新显示。
  win.hide();
  assert.equal(visible, false);
  controller.revealWindow({ checkBundle: false });
  assert.equal(visible, true);
  assert.ok(shownCount >= 3);
});

test("quit-coordinator recoverFromInstallFailure clears exitReady and sends idle progress", async () => {
  const { EventEmitter } = require("node:events");
  /** @type {Array<{channel:string,payload:any}>} */
  const events = [];
  let previewSuppressed = true;
  let announced = 0;
  const mainFrame = { url: "areal-ui://app/" };
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame,
    isDestroyed: () => false,
  });
  const fakeWindow = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents,
  });
  /** @type {ReturnType<typeof createQuitCoordinator>} */
  let coordinator;
  coordinator = createQuitCoordinator({
    app: /** @type {any} */ ({
      isPackaged: false,
      getPath: () => os.tmpdir(),
      quit() {},
      relaunch() {},
      exit() {},
    }),
    dialog: /** @type {any} */ ({ showMessageBox: async () => ({ response: 1 }) }),
    diagnostics: /** @type {any} */ ({ record() {} }),
    showMessageBox: async () => /** @type {any} */ ({ response: 0 }),
    confirmHostQuit: /** @type {any} */ (async () => ({ stopped: false })),
    confirmHostStop: /** @type {any} */ (async () => ({ stopped: true })),
    sendDesktopEvent: /** @type {any} */ (
      /** @param {unknown} _wc @param {string} channel @param {any} [payload] */
      (_wc, channel, payload) => {
        events.push({ channel, payload });
        if (channel === "areal-core:quit-request") {
          queueMicrotask(() => {
            coordinator.handleQuitDecision(
              /** @type {any} */ ({ sender: webContents, senderFrame: mainFrame }),
              { id: payload, allowed: true },
            );
          });
        }
      }
    ),
    getWindow: () => /** @type {any} */ (fakeWindow),
    isRendererAlive: () => true,
    isRendererResponsive: () => true,
    isPreloadActive: () => true,
    revealWindow() {},
    announceWindowOpened() {
      announced++;
    },
    settleWindow: async () => {},
    getBackend: () =>
      /** @type {any} */ ({
        serviceExited: true,
        status: { connected: false },
        waitForApplicationReady: async () => {},
        checkLifecycle: async () => {},
        prepareQuit: async () => {},
        completeApplicationQuit: async () => {},
        shutdown: async () => {},
        reportLifecycleError() {},
      }),
    getPreview: () =>
      /** @type {any} */ ({
        /** @param {boolean} v */
        setPresentationSuppressed(v) {
          previewSuppressed = v;
        },
        dispose: async () => {},
      }),
    releasePackageForInstall: async () => {},
  });
  await coordinator.requestQuit("install");
  assert.equal(coordinator.isExitReady(), true);
  assert.equal(coordinator.recoverFromInstallFailure(), true);
  assert.equal(coordinator.isExitReady(), false);
  assert.equal(coordinator.isQuitting(), false);
  assert.equal(previewSuppressed, false);
  assert.ok(announced >= 1);
  assert.ok(
    events.some((e) => e.channel === "areal-core:quit-progress" && e.payload?.state === "idle"),
  );
});
