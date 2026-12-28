"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createUpdater } = require("../app/src/update/controller.cjs");
const { prepareNativeInstall } = require("../app/src/update/native-ready.cjs");
const {
  githubFeedUrl,
  githubBetaFeedUrl,
  newer,
  validateUpdate,
} = require("../app/src/update/config.cjs");

const offer = (version) => ({
  version,
  files: [
    {
      url: `https://github.com/areal-project/AReaL-Harness/releases/download/gui-v${version}/AReaLHarness-${version}-macos-arm64.zip`,
      sha512: Buffer.alloc(64).toString("base64"),
      size: 123,
    },
  ],
});
function fixture(options = {}) {
  const calls = [],
    states = [];
  const updater = new EventEmitter();
  updater.setFeedURL = (config) => calls.push(["feed", config]);
  updater.checkForUpdates = async () => ({ updateInfo: offer("0.1.12") });
  updater.downloadUpdate = async () => {
    calls.push("download");
    updater.emit("download-progress", { percent: 42 });
  };
  updater.quitAndInstall = () => calls.push("install");
  const controller = createUpdater({
    updater,
    config: { feedUrl: githubFeedUrl },
    version: "0.1.11",
    platform: "darwin",
    arch: "arm64",
    onState: (state) => states.push(state),
    hasWork: async () => false,
    prepareNativeInstall: async () => calls.push("native-ready"),
    prepareInstall: async () => {
      calls.push("stop-core");
      return { clientQuitPrepared: true, packageUsersReleased: true, hostStopped: true };
    },
    log: { warn() {} },
    ...options,
  });
  return { updater, controller, calls, states };
}
// 界面模式下载完成只到 ready；第二次点击“重启并安装”才进入安装。
const downloadAndRestart = async (controller) => {
  await controller.download();
  return controller.download();
};

test("adjacent formal version passes safety checks before native staging and handoff", async () => {
  const { controller, calls, states } = fixture();
  assert.equal((await controller.check()).status, "available");
  assert.equal((await controller.download()).status, "ready");
  assert.deepEqual(calls.slice(1), ["download"]);
  assert.equal(states.find((state) => state.percent === 42).status, "downloading");
  // 后台检查和菜单里的“检查更新…”都不能替用户重启。
  await controller.check();
  await controller.check(true);
  assert.equal(controller.state().status, "ready");
  assert.deepEqual(calls.slice(1), ["download"]);
  assert.equal((await controller.download()).status, "installing");
  assert.deepEqual(calls.slice(1), ["download", "stop-core", "native-ready", "install"]);
  await controller.install();
  await controller.download();
  assert.deepEqual(calls.slice(1), ["download", "stop-core", "native-ready", "install"]);
});

for (const failed of [false, true])
  test(`disabling beta discards the pending check (${failed ? "failed" : "offer"})`, async () => {
    const { updater, controller, calls } = fixture();
    let finish;
    let checks = 0;
    updater.checkForUpdates = () => {
      checks++;
      return checks === 1
        ? new Promise((resolve, reject) => {
            finish = () =>
              failed
                ? reject(new Error("Old beta feed unavailable"))
                : resolve({ updateInfo: offer("0.2.0-beta.1") });
          })
        : Promise.resolve({ updateInfo: offer("0.1.12") });
    };
    const pending = controller.setChannel(true);
    await controller.setChannel(false);
    finish();
    await pending;
    assert.equal(controller.state().channel, "stable");
    assert.equal(controller.state().version, "0.1.12");
    assert.equal(checks, 2);
    await controller.download();
    assert.equal(controller.state().downloaded, "0.1.12");
    assert.equal(calls.filter((call) => call === "download").length, 1);
  });

test("busy work defers install and idle retry uses the same verified download", async () => {
  let busy = true;
  const { controller, calls } = fixture({ hasWork: async () => busy });
  await controller.check();
  assert.equal((await downloadAndRestart(controller)).status, "deferred");
  assert.deepEqual(calls.slice(1), ["download"]);
  busy = false;
  assert.equal((await controller.install()).status, "installing");
  assert.deepEqual(calls.slice(1), ["download", "stop-core", "native-ready", "install"]);
});

test("activity appearing at admission is deferred without native replacement", async () => {
  let busy = true;
  const { controller, calls } = fixture({
    prepareInstall: async () => {
      if (busy) throw Object.assign(new Error("busy at atomic admission"), { code: "CORE_BUSY" });
      calls.push("stop-core");
      return { clientQuitPrepared: true, packageUsersReleased: true, hostStopped: false };
    },
  });
  await controller.check();
  assert.equal((await downloadAndRestart(controller)).status, "deferred");
  assert.deepEqual(calls.slice(1), ["download"]);
  busy = false;
  await controller.install();
  assert.deepEqual(calls.slice(1), ["download", "stop-core", "native-ready", "install"]);
});

test("download interruption or checksum error preserves Core and supports retry", async () => {
  for (const message of ["connection interrupted", "SHA-512 mismatch"]) {
    const { updater, controller, calls, states } = fixture();
    updater.downloadUpdate = async () => {
      throw new Error(message);
    };
    await controller.check();
    const failed = await controller.download();
    assert.equal(failed.status, "error");
    assert.equal(failed.detail, "更新下载未完成，请重试。");
    assert.equal(
      failed.diagnosticCode,
      message === "SHA-512 mismatch" ? "UPDATE_CHECKSUM" : "UPDATE_DOWNLOAD",
    );
    assert.doesNotMatch(JSON.stringify(states), new RegExp(message));
    assert.deepEqual(calls.slice(1), []);
    updater.downloadUpdate = async () => calls.push("download");
    await downloadAndRestart(controller);
    assert.deepEqual(calls.slice(1), ["download", "stop-core", "native-ready", "install"]);
  }
});

test("failed native staging after safe shutdown requires manual reconciliation", async () => {
  const notices = [];
  const { controller, calls } = fixture({
    notify: async (options) => {
      notices.push(options);
      return { response: 0 };
    },
    prepareNativeInstall: async () => {
      throw new Error("native signature rejected");
    },
  });
  await controller.check();
  assert.equal((await downloadAndRestart(controller)).status, "error");
  assert.match(controller.state().detail, /已停止当前工作.*安装结果待确认/);
  assert.equal(controller.state().diagnosticCode, "UPDATE_SIGNATURE");
  assert.doesNotMatch(JSON.stringify([controller.state(), notices]), /native signature rejected/);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].message, "更新安装尚未完成");
  assert.match(notices[0].detail, /已停止当前工作.*退出并重新打开/);
  assert.deepEqual(calls.slice(1), ["download", "stop-core"]);
  await controller.install();
  await controller.download();
  await controller.check(true);
  assert.deepEqual(calls.slice(1), ["download", "stop-core"]);
});

test("a rejected package user check cannot arm native installation on normal exit", async () => {
  let armed = false;
  const { controller, calls } = fixture({
    prepareInstall: async () => {
      throw Object.assign(new Error("another profile is using this package"), {
        code: "LIFECYCLE_BLOCKED",
      });
    },
    prepareNativeInstall: async () => {
      armed = true;
    },
  });
  await controller.check();
  assert.equal((await downloadAndRestart(controller)).status, "deferred");
  assert.equal(controller.state().diagnosticCode, "LIFECYCLE_BLOCKED");
  assert.equal(armed, false);
  assert.deepEqual(calls.slice(1), ["download"]);
});

test("handoff failure after staging cannot be repeated by automatic actions", async () => {
  const { controller, updater, calls } = fixture();
  updater.quitAndInstall = () => {
    calls.push("install");
    throw new Error("handoff failed");
  };
  await controller.check();
  assert.equal((await downloadAndRestart(controller)).status, "error");
  await controller.install();
  await controller.download();
  await controller.check(true);
  assert.deepEqual(calls.slice(1), ["download", "stop-core", "native-ready", "install"]);
});

test("unknown stop result cannot be replayed by idle, check, or download actions", async () => {
  let requests = 0;
  const { controller, calls } = fixture({
    prepareInstall: async () => {
      requests++;
      throw Object.assign(new Error("receipt unknown"), { submissionUnknown: true });
    },
  });
  await controller.check();
  assert.equal((await downloadAndRestart(controller)).status, "error");
  await controller.install();
  await controller.check(true);
  await controller.download();
  assert.equal(requests, 1);
  assert.equal(controller.state().status, "error");
  assert.deepEqual(calls.slice(1), ["download"]);
});

test("check errors are visible and a successful retry clears them", async () => {
  const { updater, controller } = fixture();
  updater.checkForUpdates = async () => {
    throw new Error("feed unavailable");
  };
  // 定时检查与切换频道的失败只记日志；用户发起的检查才上屏。
  assert.equal((await controller.check(false, { background: true })).status, "idle");
  assert.equal((await controller.setChannel(true)).status, "idle");
  assert.equal(controller.state().detail, "");
  assert.equal((await controller.check()).status, "error");
  assert.equal(controller.state().detail, "暂时无法检查更新，请稍后重试。");
  assert.equal(controller.state().diagnosticCode, "UPDATE_CHECK");
  updater.checkForUpdates = async () => ({ updateInfo: offer("0.1.12") });
  assert.equal((await controller.check()).status, "available");
  assert.equal(controller.state().detail, "");
});

test("the download action retries a failed check without downloading the newly found offer", async () => {
  const { updater, controller, calls } = fixture();
  updater.checkForUpdates = async () => {
    throw new Error("net::ERR_NETWORK_CHANGED");
  };
  await controller.check();
  let finishCheck;
  updater.checkForUpdates = () =>
    new Promise((resolve) => {
      finishCheck = resolve;
    });
  const retry = controller.download();
  assert.equal(controller.state().checking, true);
  await controller.download();
  assert.deepEqual(calls.slice(1), []);
  finishCheck({ updateInfo: offer("0.1.12") });
  assert.equal((await retry).status, "available");
  assert.equal(controller.state().detail, "");
  assert.deepEqual(calls.slice(1), []);
  await downloadAndRestart(controller);
  assert.deepEqual(calls.slice(1), ["download", "stop-core", "native-ready", "install"]);
});

test("retry clears the check error when the feed has no newer version", async () => {
  for (const result of [null, { updateInfo: offer("0.1.11") }]) {
    const { updater, controller, calls } = fixture();
    updater.checkForUpdates = async () => {
      throw new Error("net::ERR_NETWORK_CHANGED");
    };
    await controller.check();
    updater.checkForUpdates = async () => result;
    const state = await controller.download();
    assert.equal(state.status, "idle");
    assert.equal(state.checking, false);
    assert.equal(state.detail, "");
    assert.deepEqual(calls.slice(1), []);
  }
});

test("preview has no automatic channel and invalid offers never become installable", async () => {
  const preview = fixture({ config: null, version: "0.1.12-test.1" });
  assert.equal((await preview.controller.check()).enabled, false);
  assert.deepEqual(preview.calls, []);
  const { updater, controller, calls } = fixture();
  updater.checkForUpdates = async () => ({ updateInfo: { ...offer("0.1.12"), files: [] } });
  assert.equal((await controller.check()).status, "error");
  await controller.download();
  assert.deepEqual(calls.slice(1), []);
  for (const version of ["0.1.10", "0.1.11", "0.1.12-test.1"]) {
    updater.checkForUpdates = async () => ({ updateInfo: offer(version) });
    assert.equal((await controller.check()).downloaded, undefined);
    await controller.download();
    assert.deepEqual(calls.slice(1), []);
  }
  assert.equal(validateUpdate(offer("0.1.12"), githubFeedUrl).version, "0.1.12");
});

test("versions follow semver with only X.Y.Z and X.Y.Z-beta.N accepted", () => {
  const ascending = [
    "0.1.18",
    "0.2.0-beta.1",
    "0.2.0-beta.2",
    "0.2.0-beta.10",
    "0.2.0",
    "0.2.1-beta.1",
  ];
  for (let i = 1; i < ascending.length; i++) {
    assert.equal(newer(ascending[i], ascending[i - 1]), true, ascending[i]);
    assert.equal(newer(ascending[i - 1], ascending[i]), false, ascending[i - 1]);
  }
  for (const version of ["0.2.0-rc.1", "0.2.0-beta.0", "0.2.0-beta", "v0.2.0", "0.2"])
    assert.equal(newer(version, "0.1.0"), false, version);
  assert.throws(() => validateUpdate(offer("0.2.0-beta.1"), githubFeedUrl), /正式更新频道/);
  assert.equal(validateUpdate(offer("0.2.0-beta.1"), githubBetaFeedUrl).version, "0.2.0-beta.1");
});

test("beta switch moves to the beta feed, and turning it off never downgrades", async () => {
  const feeds = { [githubFeedUrl]: "0.2.0", [githubBetaFeedUrl]: "0.2.1-beta.1" };
  const { updater, controller, calls } = fixture({ version: "0.2.0" });
  const feed = () => calls.filter((call) => call[0] === "feed").at(-1)[1].url;
  updater.checkForUpdates = async () => ({ updateInfo: offer(feeds[feed()]) });
  assert.equal(feed(), githubFeedUrl);
  assert.equal((await controller.check()).status, "idle");
  const found = await controller.setChannel(true);
  assert.equal(found.channel, "beta");
  assert.equal(feed(), githubBetaFeedUrl);
  assert.equal(found.status, "available");
  assert.equal(found.version, "0.2.1-beta.1");
  const back = await controller.setChannel(false);
  assert.equal(feed(), githubFeedUrl);
  assert.equal(back.status, "idle");
  assert.equal(back.version, undefined);
  assert.deepEqual(
    calls.filter((call) => call[0] !== "feed"),
    [],
  );
});

test("a beta install on the stable channel waits until stable passes it", async () => {
  const { updater, controller } = fixture({ version: "0.2.1-beta.1" });
  for (const [version, status] of [
    ["0.2.0", "idle"],
    ["0.2.1", "available"],
  ]) {
    updater.checkForUpdates = async () => ({ updateInfo: offer(version) });
    assert.equal((await controller.check()).status, status, version);
  }
});

test("release channels: stable feeds both channels, beta only beta, never downward", async () => {
  const { channelsFor, channelStep } = await import("./release-channels.mjs");
  assert.deepEqual(
    channelsFor("0.2.0").map((channel) => channel.tag),
    ["gui-update-channel", "gui-beta-channel"],
  );
  assert.deepEqual(
    channelsFor("0.2.1-beta.1").map((channel) => channel.tag),
    ["gui-beta-channel"],
  );
  assert.equal(channelStep("0.2.0", undefined), "advance");
  assert.equal(channelStep("0.2.0", "0.2.0-beta.3"), "advance");
  assert.equal(channelStep("0.2.0", "0.2.0"), "unchanged");
  assert.throws(() => channelStep("0.2.0", "0.2.1-beta.1"), /refusing/);
});

test("native staging readiness, rejection, and timeout release every owned listener", async () => {
  for (const event of ["update-downloaded", "update-not-available", "error", "timeout", "throw"]) {
    const native = new EventEmitter();
    native.checkForUpdates = () => {
      if (event === "throw") throw new Error("native throw");
      if (event !== "timeout")
        queueMicrotask(() => native.emit(event, new Error("native rejection")));
    };
    const pending = prepareNativeInstall(native, 10);
    if (event === "update-downloaded") await pending;
    else await assert.rejects(pending, /原生更新|native/);
    assert.deepEqual(native.eventNames(), []);
    native.checkForUpdates = () => queueMicrotask(() => native.emit("update-downloaded"));
    await prepareNativeInstall(native, 1000);
    assert.deepEqual(native.eventNames(), []);
  }
});

test("manual checks replace or recall offers and never download a stale target", async () => {
  const { controller, updater, calls } = fixture();
  await controller.check();
  updater.checkForUpdates = async () => ({ updateInfo: offer("0.1.13") });
  assert.equal((await controller.check()).version, "0.1.12");
  const refreshed = await controller.check(true);
  assert.equal(refreshed.version, "0.1.13");
  assert.ok(refreshed.lastCheckedAt > 0);
  updater.checkForUpdates = async () => ({ updateInfo: offer("0.1.11") });
  assert.equal((await controller.check(true)).version, undefined);
  await controller.download();
  assert.deepEqual(calls.slice(1), []);
  updater.checkForUpdates = async () => ({ updateInfo: offer("0.1.14") });
  await controller.check(true);
  updater.checkForUpdates = async () => ({ updateInfo: { ...offer("0.1.15"), files: [] } });
  assert.equal((await controller.check(true)).status, "error");
  await controller.download();
  assert.deepEqual(calls.slice(1), []);
});

for (const failure of ["async error", "non-exit", "late native success"]) {
  test(`native handoff: ${failure} offers one safe exit without replay`, async () => {
    const native = new EventEmitter();
    native.checkForUpdates = () => {};
    const notices = [];
    const recovered = [];
    const { controller, updater, calls } = fixture({
      exitTimeoutMs: 10,
      ...(failure === "late native success"
        ? { prepareNativeInstall: () => prepareNativeInstall(native, 5) }
        : {}),
      notify: async (options) => {
        notices.push(options);
        native.emit("update-downloaded");
        return { response: 1 };
      },
      recoverAfterInstallFailure: async () => recovered.push("exit"),
    });
    await controller.check();
    await downloadAndRestart(controller);
    if (failure === "async error") updater.emit("error", new Error("Squirrel failed"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(controller.state().installing, false);
    assert.equal(controller.state().status, "error");
    assert.equal(notices.length, 1);
    assert.match(notices[0].buttons[1], /退出/);
    if (failure === "async error") {
      assert.match(notices[0].detail, /安装结果待确认/);
      assert.equal(controller.state().diagnosticCode, "UPDATE_INSTALL");
      assert.doesNotMatch(JSON.stringify(notices), /Squirrel failed/);
    }
    assert.deepEqual(recovered, ["exit"]);
    await controller.install();
    assert.equal(
      calls.filter((c) => c === "install").length,
      failure === "late native success" ? 0 : 1,
    );
  });
}

test("publishing only bootstraps explicit missing releases or assets", async () => {
  const { readChannel, channelsFor } = await import("./release-channels.mjs");
  const [channel] = channelsFor("0.2.1-beta.1");
  for (const failure of ["timeout", "HTTP 500", "404 proxy error"]) {
    assert.throws(
      () =>
        readChannel(channel, () => {
          throw new Error(failure);
        }),
      new RegExp(failure),
    );
  }
  const missing = () => {
    throw Object.assign(new Error("gh"), {
      stderr: "gh: Not Found (HTTP 404)\n",
      stdout: '{"message":"Not Found","status":"404"}',
    });
  };
  assert.deepEqual(readChannel(channel, missing), { exists: false });
  assert.deepEqual(
    readChannel(channel, () => JSON.stringify({ assets: [] })),
    { exists: true },
  );
  const read = (body) =>
    readChannel(channel, (path) =>
      path.endsWith("/assets/42")
        ? body
        : JSON.stringify({ assets: [{ name: "latest-mac.yml", id: 42, state: "uploaded" }] }),
    );
  for (const bad of ["version: [", "{}", "version: 0.1.10"]) assert.throws(() => read(bad));
  const current = read(JSON.stringify(offer("0.3.0-beta.2")));
  assert.equal(current.version, "0.3.0-beta.2");
  const { channelStep } = await import("./release-channels.mjs");
  assert.throws(() => channelStep("0.2.1-beta.1", current.version), /refusing/);
});

test("stale reminder clicks cannot install or download a different offer", async () => {
  const { controller, calls } = fixture();
  await controller.perform("check");
  await controller.perform("download", "0.1.10");
  assert.deepEqual(calls.slice(1), []);
  await controller.perform("download", "0.1.12");
  await controller.perform("download", "0.1.12");
  await controller.perform("install", "0.1.10");
  assert.deepEqual(calls.slice(1), ["download"]);
  await controller.perform("install", "0.1.12");
  assert.deepEqual(calls.slice(1), ["download", "stop-core", "native-ready", "install"]);
});

test("channel preflight and final read preserve newer beta and reject unstable reads before upload", async () => {
  const { advanceChannels } = await import("./release-channels.mjs");
  const writes = [];
  const publish = (read) =>
    advanceChannels(offer("0.2.1"), "manifest", true, read, (...args) => writes.push(args));
  assert.throws(
    () =>
      publish(({ tag }) => {
        if (tag === "gui-beta-channel") throw new Error("beta timeout");
        return { exists: true };
      }),
    /beta timeout/,
  );
  assert.deepEqual(writes, []);
  let reads = 0;
  assert.throws(
    () => publish(() => ({ exists: true, version: ++reads < 3 ? "0.2.0" : "0.2.2" })),
    /refusing/,
  );
  assert.deepEqual(writes, []);
  publish(({ tag }) => ({
    exists: true,
    version: tag === "gui-beta-channel" ? "0.3.0-beta.1" : "0.2.0",
  }));
  assert.deepEqual(writes, [["release", "upload", "gui-update-channel", "manifest", "--clobber"]]);
});

test("a confirmed quit disarms recovery and a declined recovery stays available from the menu", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const notices = [];
  const options = {
    installedVersion: () => "0.1.12",
    notify: async (notice) => {
      notices.push(notice);
      return { response: 0 };
    },
  };
  const normal = fixture(options);
  await normal.controller.check();
  await downloadAndRestart(normal.controller);
  normal.controller.stopObservingExit();
  t.mock.timers.tick(30000);
  assert.equal(notices.length, 0);
  const failed = fixture(options);
  await failed.controller.check();
  await downloadAndRestart(failed.controller);
  t.mock.timers.tick(30000);
  await new Promise(setImmediate);
  assert.equal(notices.length, 1);
  assert.match(notices[0].detail, /0\.1\.12/);
  await failed.controller.check(true);
  assert.equal(notices[1].message, notices[0].message);
  assert.equal(failed.calls.filter((call) => call === "install").length, 1);
});

test("staged runtime can survive install, but incomplete package or client evidence blocks handoff", async () => {
  const ok = { clientQuitPrepared: true, packageUsersReleased: true, hostStopped: false };
  for (const admission of [
    ok,
    { ...ok, clientQuitPrepared: false },
    { ...ok, packageUsersReleased: false },
    { ...ok, hostStopped: undefined },
    undefined,
  ]) {
    const { controller, calls } = fixture({ prepareInstall: async () => admission });
    await controller.check();
    await downloadAndRestart(controller);
    assert.equal(calls.includes("install"), admission === ok);
    assert.equal(calls.includes("native-ready"), admission === ok);
  }
});

test("a profile reopening the package during native validation prevents handoff", async () => {
  const { controller, calls } = fixture({
    prepareInstall: async () => ({
      clientQuitPrepared: true,
      packageUsersReleased: true,
      hostStopped: false,
      recheckPackage: async () => {
        calls.push("rescan");
        throw new Error("profile reopened");
      },
    }),
  });
  await controller.check();
  await downloadAndRestart(controller);
  await controller.install();
  assert.match(controller.state().detail, /安装结果待确认/);
  assert.doesNotMatch(controller.state().detail, /已停止当前工作/);
  assert.deepEqual(calls.slice(1), ["download", "native-ready", "rescan"]);
});

test("manual checks publish only safe diagnostics and clear them on retry", async () => {
  const notices = [],
    logs = [];
  const { controller, updater, states } = fixture({
    notify: async (options) => notices.push(options),
    log: { warn: (...args) => logs.push(args) },
  });
  updater.checkForUpdates = async () => {
    throw new Error("net::ERR_NETWORK_CHANGED at /private/secret?token=private");
  };
  const failed = await controller.check(true);
  assert.equal(failed.diagnosticCode, "ERR_NETWORK_CHANGED");
  assert.equal(notices[0].detail, "暂时无法检查更新，请稍后重试。");
  assert.doesNotMatch(JSON.stringify([states, notices, logs]), /private|secret|token/);
  updater.checkForUpdates = async () => ({ updateInfo: offer("0.1.12") });
  assert.equal((await controller.check()).status, "available");
  assert.equal(controller.state().diagnosticCode, undefined);
});

test("broken startup uses the disk proxy and CA before checking, downloading and handing off", async (t) => {
  const { prepareStartup } = require("../app/src/core/generated/repair-mode.cjs");
  const {
    createDesktopNetworkPolicyCoordinator,
  } = require("@areal/workbench/node/desktop-network");
  const {
    readShellPreferences,
    writeShellPreferences,
  } = require("../app/src/core/generated/shell-prefs.cjs");
  const { mkdtemp, writeFile, rm } = require("node:fs/promises");
  const { join } = require("node:path");
  const home = await mkdtemp(join(require("node:os").tmpdir(), "repair-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ca = join(home, "root.pem");
  await writeFile(ca, require("node:tls").rootCertificates[0]);
  writeShellPreferences(
    home,
    { httpProxy: "http://proxy.invalid:3128", httpProxyNoProxy: "", httpProxyCaCertPath: ca },
    false,
  );
  assert.equal(readShellPreferences(home).hardwareAcceleration, false);
  const events = [];
  const session = {
    webRequest: { onBeforeRequest() {} },
    setProxy: async (rules) => events.push(rules.proxyRules),
    closeAllConnections: async () => {},
    setCertificateVerifyProc: (proc) => events.push(typeof proc),
  };
  const network = createDesktopNetworkPolicyCoordinator(() => [{ session }]);
  const buttons = ["Check for Updates", "Download Update", "Restart and Install Update"];
  const result = await prepareStartup({
    app: Object.assign(new EventEmitter(), {
      isPackaged: true,
      getLocale: () => "en",
      getPath: () => home,
      quit: assert.fail,
    }),
    dialog: {
      async showMessageBox(options) {
        assert.equal(options.message, "Repair Mode");
        assert.doesNotMatch(JSON.stringify(options), /deadbeef|\.cjs|Error:/);
        assert.deepEqual(options.buttons, [buttons.shift(), "Retry Startup", "Quit"]);
        return { response: 0 };
      },
    },
    cfg: {
      serviceOptions() {
        throw new Error("deadbeef at bootstrap.cjs");
      },
      serviceHome: () => home,
    },
    retryNetworkPolicy: () => network.apply(readShellPreferences(home)),
    setupUpdater(options) {
      assert.equal(options.repairMode, true);
      events.push("setup");
      const { controller, updater } = fixture({
        ...options,
        prepareNativeInstall: async () => events.push("native"),
      });
      t.after(controller.stopObservingExit);
      updater.checkForUpdates = async () => {
        events.push("check");
        return { updateInfo: offer("0.1.12") };
      };
      updater.downloadUpdate = async () => events.push("download");
      updater.quitAndInstall = () => events.push("handoff");
      return controller;
    },
    releasePackage: async (options) => {
      assert.deepEqual(options, {
        offline: true,
        repair: true,
        packaged: true,
        profile: home,
        home,
      });
      events.push("scan");
      return async () => events.push("rescan");
    },
  });
  assert.equal(result, undefined);
  const policy = ["http://proxy.invalid:3128", "function"];
  assert.deepEqual(events, [
    ...policy,
    "setup",
    ...policy,
    "check",
    ...policy,
    "download",
    "scan",
    "native",
    "rescan",
    "handoff",
  ]);
});

test("repair requires the second scan and offers only quit after an ambiguous native handoff", async () => {
  const notices = [];
  let quits = 0;
  const admission = { clientQuitPrepared: true, packageUsersReleased: true, hostStopped: false };
  const { controller, calls } = fixture({
    repairMode: true,
    prepareInstall: async () => admission,
    notify: async (options) => {
      notices.push(options);
      return { response: 0 };
    },
    recoverAfterInstallFailure: async () => {
      quits++;
    },
  });
  await controller.check();
  await controller.download();
  assert.equal((await controller.install()).status, "deferred");
  assert.deepEqual(calls.slice(1), ["download"]);
  admission.recheckPackage = async () => {
    throw new Error("late holder");
  };
  await controller.install();
  await controller.install();
  assert.equal(quits, 1);
  assert.equal(notices[0].buttons.length, 1);
  assert.deepEqual(calls.slice(1), ["download", "native-ready"]);
});

test("a stalled repair update check keeps quit available and never starts a duplicate", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { prepareStartup } = require("../app/src/core/generated/repair-mode.cjs");
  const prompts = [];
  let checks = 0;
  let quit = false;
  const result = prepareStartup({
    cfg: {
      serviceOptions() {
        throw Error("failed");
      },
    },
    app: {
      getLocale: () => "en",
      quit: () => {
        quit = true;
      },
    },
    dialog: {
      showMessageBox: async (options) => {
        prompts.push(options.buttons[0]);
        return { response: prompts.length === 3 ? options.cancelId : 0 };
      },
    },
    retryNetworkPolicy: async () => ({ ok: true }),
    setupUpdater(options) {
      const { controller, updater } = fixture(options);
      updater.checkForUpdates = () => {
        checks++;
        return new Promise(() => {});
      };
      return controller;
    },
  });
  await new Promise(setImmediate);
  t.mock.timers.tick(4000);
  await new Promise(setImmediate);
  t.mock.timers.tick(4000);
  await result;
  assert.deepEqual(prompts, ["Check for Updates", "Keep Waiting", "Keep Waiting"]);
  assert.equal(checks, 1);
  assert.equal(quit, true);
});

for (const scenario of [
  "success",
  "native dismissed",
  "rescan dismissed",
  "rescan threw",
  "rescan quit",
  "first blocked",
]) {
  test("repair quit ownership through staging and recovery: " + scenario, async (t) => {
    const { prepareStartup } = require("../app/src/core/generated/repair-mode.cjs");
    const events = [];
    const app = Object.assign(new EventEmitter(), {
      isPackaged: true,
      getLocale: () => "en",
      getPath: () => "/fixture",
      quit: () => attempt("quit"),
    });
    function attempt(stage) {
      let blocked = false;
      app.emit("before-quit", {
        preventDefault() {
          blocked = true;
        },
      });
      events.push([stage, blocked]);
    }
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args));
    let prompts = 0;
    await prepareStartup({
      app,
      cfg: {
        serviceOptions() {
          throw Object.assign(new Error("private/path/deadbeef"), { code: "ENOENT" });
        },
        serviceHome: () => "/fixture",
      },
      retryNetworkPolicy: async () => ({ ok: true }),
      dialog: {
        async showMessageBox(options) {
          assert.equal(options.message, "Repair Mode");
          if (++prompts <= 3) return { response: 0 };
          assert.equal(prompts, 4);
          if (scenario === "first blocked") {
            assert.match(options.detail, /other windows/i);
            attempt("recovered");
          } else assert.deepEqual(options.buttons, ["Quit"]);
          return { response: options.cancelId };
        },
      },
      setupUpdater(options) {
        const { controller, updater } = fixture({
          ...options,
          prepareNativeInstall: async () => {
            attempt("native");
            if (scenario.startsWith("native")) throw new Error("failed staging");
          },
          notify: async () => {
            events.push(["recovery"]);
            if (scenario === "rescan threw") throw new Error("unavailable");
            return { response: scenario === "rescan quit" ? 0 : 1 };
          },
        });
        t.after(controller.stopObservingExit);
        updater.quitAndInstall = () => attempt("handoff");
        return controller;
      },
      releasePackage: async () => {
        attempt("scan");
        if (scenario === "first blocked")
          throw Object.assign(new Error(), { code: "LIFECYCLE_BLOCKED" });
        return async () => {
          attempt("rescan");
          if (scenario.startsWith("rescan")) throw new Error("late holder");
        };
      },
    });
    assert.deepEqual(events, [
      ["scan", true],
      ...(scenario === "first blocked"
        ? [["recovered", false]]
        : [["native", true], ...(scenario.startsWith("native") ? [] : [["rescan", true]])]),
      ...(scenario === "success"
        ? [["handoff", false]]
        : [...(scenario === "first blocked" ? [] : [["recovery"]]), ["quit", false]]),
    ]);
    assert.equal(app.listenerCount("before-quit"), 0);
    assert.equal(prompts, scenario === "success" || scenario === "rescan quit" ? 3 : 4);
    assert.match(JSON.stringify(warnings), /BOOTSTRAP_MISSING/);
    assert.doesNotMatch(JSON.stringify(warnings), /private|deadbeef/);
  });
}

test("canonical bundle excludes a second profile across native submission and unknown outcome", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { spawnSync } = require("node:child_process");
  const { installMarker } = require("../app/src/update/package-users.cjs");
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "install-race-"));
  const bundle = path.join(root, "target.app");
  const executable = path.join(bundle, "Contents/MacOS/product");
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, "");
  const alias = path.join(root, "alias");
  fs.symlinkSync(executable, alias);
  const marker = installMarker(executable);
  t.after(() => {
    fs.rmSync(marker, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const effects = path.join(root, "effects");
  const second = () =>
    spawnSync(
      process.execPath,
      [
        "-e",
        `const {admitPackageLaunch}=require(process.argv[1]);
     try { admitPackageLaunch(process.argv[2]); } catch { process.exit(75); }
     require("node:fs").appendFileSync(process.argv[3], "writer\\n");`,
        require.resolve("../app/src/update/package-users.cjs"),
        alias,
        effects,
      ],
      { env: { ...process.env, HOME: root, AREAL_GUI_USER_DATA: path.join(root, "profile2") } },
    ).status;
  assert.equal(second(), 0);
  const options = {
    bundleExecutable: executable,
    prepareInstall: async () => ({
      clientQuitPrepared: true,
      packageUsersReleased: true,
      hostStopped: false,
      recheckPackage: async () => assert.equal(second(), 75),
    }),
    prepareNativeInstall: async () => assert.equal(second(), 75),
  };
  const { controller, updater } = fixture(options);
  updater.quitAndInstall = () => {
    assert.equal(second(), 75);
    fs.appendFileSync(effects, "installer\n");
    throw new Error("lost native response");
  };
  await controller.check();
  await downloadAndRestart(controller);
  await controller.install();
  assert.equal(second(), 75);
  const retry = fixture(options);
  await retry.controller.check();
  await downloadAndRestart(retry.controller);
  assert.equal(retry.calls.includes("install"), false);
  assert.deepEqual(
    fs
      .readFileSync(marker, "utf8")
      .trim()
      .split("\n")
      .map((v) => JSON.parse(v).phase),
    ["acquired", "submitted", "unknown"],
  );
  assert.equal(fs.readFileSync(effects, "utf8"), "writer\ninstaller\n");
});

test("post-fence opener aborts before native submission and releases the bundle", async (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { installMarker, admitPackageLaunch } = require("../app/src/update/package-users.cjs");
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "install-abort-"));
  const executable = path.join(root, "target.app/Contents/MacOS/product");
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, "");
  const marker = installMarker(executable);
  t.after(() => {
    fs.rmSync(marker, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const phases = [];
  const { controller, calls } = fixture({
    bundleExecutable: executable,
    prepareInstall: async () => ({
      clientQuitPrepared: true,
      packageUsersReleased: true,
      hostStopped: false,
      recheckPackage: async () => {
        phases.push(JSON.parse(fs.readFileSync(marker, "utf8").trim().split("\n").at(-1)).phase);
        throw Object.assign(new Error("late opener"), { code: "LIFECYCLE_BLOCKED" });
      },
    }),
  });
  await controller.check();
  await downloadAndRestart(controller);
  assert.deepEqual(phases, ["acquired"]);
  assert.deepEqual(calls.slice(1), ["download"]);
  assert.equal(fs.existsSync(marker), false);
  admitPackageLaunch(executable);
});
