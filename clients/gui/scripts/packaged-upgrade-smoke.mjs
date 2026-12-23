import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { withSmokeDeadline } from "./smoke-deadline.mjs";
import { packagedJourneyIdentity } from "./verification-build.mjs";
import {
  readFixtureHost,
  makeFixtureDirectoriesWritable,
  assertApplicationStopped,
  stopFixtureHost,
  closeSmokeApplication,
} from "./application-cleanup.mjs";
import { testBrowserArgs } from "./support/test-browser-args.mts";
import { callHost as callWorkbenchCommand } from "./support/host-command-test-helper.mts";
import { readDesktopSnapshot, until } from "./support/desktop-fixture.mjs";
import { respondToSessionName, respondToPromptPrediction } from "./model-fixture.mjs";

const require = createRequire(new URL("../app/package.json", import.meta.url));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60000,
    ...opts,
  }).trim();
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === "ESRCH") return false;
    throw e;
  }
};
const binary = (slot) => join(slot, "Contents/Resources/areal-core/bin/areal");
const stages = ["oldBusy", "oldIdle", "replaced", "newReady", "newLazy", "reconnected", "restart"];
const frames = ["oldBusy", "oldIdle", "newReady", "newLazy", "restart"];
export function checkPair(a, b) {
  for (const entry of [a, b]) {
    assert.equal(entry.buildVersion, 1, "unsupported desktop build");
    assert.equal(entry.signatureVerified, true);
    assert.match(entry.executable, /^\/.+\.app\/Contents\/MacOS\/[^/]+$/);
    assert.ok(entry.version && entry.bundleId);
    assert.match(entry.artifactSha, /^[a-f0-9]{64}$/);
    assert.match(entry.candidateRevision, /^[a-f0-9]{40}$/);
    assert.ok(["ad-hoc", "developer-id", "notarized"].includes(entry.signing));
  }
  assert.equal(a.bundleId, b.bundleId);
  assert.notEqual(a.artifactSha, b.artifactSha, "identical package bytes");
}
const idle = (activity) =>
  activity.complete === true &&
  activity.totalActiveTasks === 0 &&
  activity.projects.length > 0 &&
  activity.projects.every((p) => p.state === "observed" && p.idleAllowed && p.activeTurns === 0);
// macOS RENAME_SWAP 在同一卷交换两个完整的 .app，旧进程在切换期间仍可读取安装路径。
function exchangeBundles(slot, next) {
  run("python3", [
    "-c",
    `import ctypes, os, sys
lib = ctypes.CDLL(None, use_errno=True)
RENAME_SWAP = 2
if lib.renamex_np(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), RENAME_SWAP):
    raise OSError(ctypes.get_errno(), "bundle exchange failed")`,
    slot,
    next,
  ]);
}
export async function installCandidate({
  slot,
  next,
  current,
  original,
  activity,
  verify,
  exchange = exchangeBundles,
}) {
  assert.equal(current.pid, original.pid);
  assert.equal(current.generation, original.generation);
  assert.ok(idle(activity), "busy or incomplete original Host");
  await exchange(slot, next);
  // 仅在 B 尚未启动时允许回退，避免在新版本写入之后重新打开旧版。
  try {
    await verify(slot);
  } catch (e) {
    await exchange(slot, next);
    throw e;
  }
}
export function checkUpgrade(r) {
  checkPair(r.oldIdentity, r.identity);
  assert.equal(r.schemaVersion, 1);
  assert.equal(r.item, "upgrade-and-recovery");
  assert.equal(r.artifactSha, r.identity.artifactSha);
  assert.equal(r.candidateRevision, r.identity.candidateRevision);
  assert.equal(r.original.modelRequests, 1);
  assert.equal(r.original.paused, true);
  assert.equal(r.original.taskNotifications, false);
  assert.ok(r.original.turnId && r.original.threadId && r.original.taskId);
  assert.deepEqual(
    r.timeline.map((x) => x.event),
    stages,
  );
  assert.ok(
    r.timeline.every(({ ms }, i) => Number.isSafeInteger(ms) && ms >= (r.timeline[i - 1]?.ms ?? 0)),
  );
  for (const name of frames) {
    assert.ok(r.frames[name].path);
    assert.match(r.frames[name].sha256, /^[a-f0-9]{64}$/);
  }
  for (const name of [
    "originalTurn",
    "settings",
    "pausedTask",
    "samePath",
    "sameHostOnReopen",
    "reconnected",
  ])
    assert.equal(r.checks[name], true, name);
  assert.equal(r.stops.length, 3);
  for (const field of ["pid", "hostPid", "generation", "stopRequestId"])
    assert.equal(new Set(r.stops.map((s) => s[field])).size, 3, field);
  assert.equal(r.launches.length, 3);
  const original = r.launches[0];
  assert.ok(
    r.replacement.originalStopHeld && r.replacement.oldScripts > 0 && r.replacement.oldStyles > 0,
  );
  assert.equal(r.replacement.appPid, original.pid);
  assert.equal(r.replacement.hostPid, original.hostPid);
  assert.equal(r.replacement.generation, original.generation);
  for (const [index, s] of r.stops.entries()) {
    const launched = r.launches[index];
    assert.equal(launched.artifactSha, (index === 0 ? r.oldIdentity : r.identity).artifactSha);
    assert.equal(launched.path, r.launches[0].path);
    for (const key of ["pid", "hostPid", "generation"]) assert.equal(launched[key], s[key]);
    assert.ok(s.lockReleased && s.pid > 1 && s.hostPid > 1 && s.stopRequestId && s.generation);
    assert.deepEqual(s.receipt, {
      requestId: s.stopRequestId,
      generation: s.generation,
      state: "completed",
    });
  }
  assert.equal(r.documents.length, 4);
  for (const d of r.documents) {
    assert.ok(d.main && d.chunks > 0 && d.frames > 0);
    assert.deepEqual(d.errors, []);
    assert.equal(d.blankFrames, 0);
  }
  assert.deepEqual(r.terminal, { state: "completed", survivors: [] });
}

async function inspect(app) {
  app = await realpath(app);
  const plist = join(app, "Contents/Info.plist");
  const key = (k) => run("/usr/libexec/PlistBuddy", ["-c", "Print :" + k, plist]);
  const name = key("CFBundleExecutable");
  assert.equal(key("CFBundleIdentifier"), "org.areal.harness.gui");
  assert.equal(name, basename(name));
  const executable = join(app, "Contents/MacOS", name);
  assert.equal(await realpath(executable), executable);
  const resources = join(app, "Contents/Resources");
  const build = await json(join(resources, "desktop-build.json"));
  const identity = await packagedJourneyIdentity(executable, "packaged-upgrade");
  assert.equal(identity.signatureVerified, true);
  const signature = run("/bin/sh", [
    "-c",
    'exec /usr/bin/codesign -dv --verbose=4 "$1" 2>&1',
    "codesign",
    app,
  ]);
  const authority = signature.match(/^Authority=(.+)$/m)?.[1];
  const teamId = signature.match(/^TeamIdentifier=(.+)$/m)?.[1];
  let signing = "ad-hoc";
  if (!signature.includes("Signature=adhoc")) {
    assert.match(authority ?? "", /^Developer ID Application:/);
    signing = "developer-id";
    try {
      const assessment = run("/bin/sh", [
        "-c",
        'exec /usr/sbin/spctl --assess --type execute -vv "$1" 2>&1',
        "spctl",
        app,
      ]);
      if (assessment.includes("source=Notarized Developer ID")) signing = "notarized";
    } catch (error) {
      if (error.status !== 3 || !error.stdout?.includes("source=Unnotarized Developer ID"))
        throw error;
    }
  }
  const asarSha = sha(await readFile(join(resources, "app.asar")));
  assert.equal(asarSha, build.files["app.asar"]);
  return {
    ...identity,
    app,
    executable,
    version: key("CFBundleShortVersionString"),
    bundleId: key("CFBundleIdentifier"),
    buildVersion: build.version,
    buildId: build.identity,
    asarSha,
    coreSha: sha(await readFile(binary(app))),
    signing,
    authority,
    teamId,
  };
}

// 监测器先于导航生效。若启动竞态漏掉主文档，证据不成立。
async function observe(context, report) {
  let doc;
  context.on("request", (req) => {
    if (req.resourceType() === "document" && req.url().startsWith("areal-ui:")) {
      doc = { main: false, chunks: 0, errors: [] };
      report.documents.push(doc);
    }
  });
  context.on("response", (res) => {
    const kind = res.request().resourceType();
    if (
      !doc ||
      !res.url().startsWith("areal-ui:") ||
      !["document", "script", "stylesheet"].includes(kind)
    )
      return;
    if (!res.ok()) doc.errors.push(kind + ":" + res.status());
    else if (kind === "document") doc.main = true;
    else if (kind === "script") doc.chunks++;
  });
  context.on("requestfailed", (req) => {
    if (["document", "script", "stylesheet"].includes(req.resourceType()))
      doc?.errors.push("failed:" + req.resourceType());
  });
  context.on("weberror", () => doc?.errors.push("pageerror"));
  context.on("console", (m) => {
    if (m.type() === "error") doc?.errors.push("console:" + sha(m.text()).slice(0, 12));
  });
  await context.addInitScript(() => {
    let seen = false;
    const state = { frames: 0, blankFrames: 0, initialBlankFrames: 0 };
    window.upgradeFrames = state;
    function sample() {
      const root = document.querySelector("#root");
      const painted = root && root.getBoundingClientRect().height > 0 && root.innerText.trim();
      if (painted) {
        seen = true;
        state.frames++;
      } else if (seen) state.blankFrames++;
      else state.initialBlankFrames++;
      requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  });
  return async (page) => {
    assert.ok(doc?.main, "main document not observed before navigation");
    const measured = await page.evaluate(() => window.upgradeFrames);
    assert.ok(measured?.frames, "no nonempty root");
    Object.assign(doc, measured);
    assert.equal(doc.blankFrames, 0);
    assert.deepEqual(doc.errors, []);
  };
}

// Electron 实包忽略 -r。仅在本次进程第一条 Main 指令处暂停，等 Playwright 订阅后才允许创建窗口。
async function launchObserved(executablePath, env, root, report) {
  const endpoint = join(root, randomUUID() + ".endpoint");
  const wrapper = join(root, "launch");
  await writeFile(
    wrapper,
    `#!/bin/bash
exec 2> >(while IFS= read -r line; do
 if [[ "$line" == "Debugger listening on ws://127.0.0.1:"* ]]; then printf '%s\\n' "$line" > "$UPGRADE_ENDPOINT"; fi
 printf '%s\\n' "$line" >&2
done)
exec "$UPGRADE_APP" "$@"
`,
    { mode: 0o700 },
  );
  const pending = require("playwright-core")._electron.launch({
    executablePath: wrapper,
    args: testBrowserArgs(["--inspect-brk=0", "-ApplePersistenceIgnoreState", "YES"]),
    env: { ...env, UPGRADE_ENDPOINT: endpoint, UPGRADE_APP: executablePath },
    timeout: 90000,
  });
  try {
    const address = await Promise.race([
      pending.then(() => {
        throw Error("missing startup barrier");
      }),
      until(
        async () =>
          (await readFile(endpoint, "utf8").catch(() => "")).match(
            /^Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+)$/m,
          )?.[1],
        "own inspector",
      ),
    ]);
    const socket = new WebSocket(address);
    try {
      await withSmokeDeadline("install navigation observer", async () => {
        await new Promise((ok, fail) => {
          socket.onopen = ok;
          socket.onerror = fail;
        });
        let nextId = 0;
        const requests = new Map(),
          paused = Promise.withResolvers();
        const send = (method, params = {}) =>
          new Promise((ok, fail) => {
            const id = ++nextId;
            requests.set(id, { ok, fail });
            socket.send(JSON.stringify({ id, method, params }));
          });
        socket.onmessage = (e) => {
          const packet = JSON.parse(e.data);
          if (packet.method === "Debugger.paused")
            paused.resolve(packet.params.callFrames[0].callFrameId);
          const entry = requests.get(packet.id);
          if (entry) {
            requests.delete(packet.id);
            if (packet.error) entry.fail(Error("inspector request failed"));
            else entry.ok(packet.result);
          }
        };
        await send("Debugger.enable");
        await send("Runtime.runIfWaitingForDebugger");
        const result = await send("Debugger.evaluateOnCallFrame", {
          callFrameId: await paused.promise,
          expression: `(()=>{
 const app=require("electron").app;
 const ready=app.whenReady.bind(app);
 const gate=new Promise(resolve=>globalThis.releaseObservation=resolve);
 app.whenReady=async()=>{await gate;return ready()};
 return true;
 })()`,
        });
        await send("Debugger.resume");
        assert.equal(result.result.value, true, "startup barrier not installed");
      });
    } finally {
      socket.close();
    }
    const app = await pending;
    const finish = await observe(app.context(), report);
    await app.evaluate(() => globalThis.releaseObservation());
    return { app, finish };
  } catch (error) {
    const launched = await pending.catch(() => null);
    if (launched) await closeSmokeApplication(launched).catch(() => {});
    throw error;
  }
}

export function requestUpgradeStop({ Menu, dialog }) {
  const stop = Menu.getApplicationMenu().getMenuItemById("host-stop-and-quit");
  if (!stop || !stop.enabled) throw new Error("Explicit Host stop unavailable");
  dialog.showMessageBox = async () => ({ response: 1 });
  stop.click();
}

export async function proveUpgradeStop(binary, reference, lifecycle) {
  const receipt = await lifecycle.readOfflineHostReceipt(binary, reference);
  assert.equal(receipt?.state, "completed");
  for (const key of ["hostId", "generation", "requestId", "strategy"])
    assert.equal(receipt[key], reference[key], key);
  await lifecycle.waitReleased(binary, reference);
  return receipt;
}

async function main() {
  const { values: opts } = parseArgs({
    options: {
      "old-app": { type: "string" },
      "new-app": { type: "string" },
      evidence: { type: "string" },
    },
  });
  assert.equal(process.platform, "darwin");
  assert.ok(
    opts["old-app"] && opts["new-app"] && opts.evidence,
    "provide --old-app --new-app --evidence",
  );
  const evidence = join(
    await realpath(dirname(resolve(opts.evidence))),
    basename(resolve(opts.evidence)),
  );
  assert.ok(!/\.app\//i.test(evidence), "evidence cannot be stored inside an application");
  await mkdir(evidence, { mode: 0o700 });
  const root = await realpath(await mkdtemp("/tmp/ahg."));
  const base = fileURLToPath(new URL("../../../target/", import.meta.url));
  await mkdir(base, { recursive: true });
  const install = await realpath(await mkdtemp(join(base, "upgrade-")));
  const slot = join(install, "AReaL Harness GUI.app"),
    next = join(install, "stage", basename(slot));
  await mkdir(dirname(next));
  const workspace = join(root, "workspace"),
    registry = join(root, "registry");
  const env = {
    HOME: join(root, "home"),
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: "zh_CN.UTF-8",
    TMPDIR: join(root, "tmp"),
    NO_PROXY: "127.0.0.1,localhost",
    AREAL_CORE_HOME: join(root, "core"),
    AREAL_CORE_USER_HOME: join(root, "user"),
    AREAL_CORE_CONFIG: join(root, "config.toml"),
    AREAL_HARNESS_SERVICE_HOME: registry,
    AREAL_CORE_DESKTOP_CONFIG: join(root, "desktop.json"),
    AREAL_GUI_USER_DATA: join(root, "electron"),
  };
  const report = {
    schemaVersion: 1,
    item: "upgrade-and-recovery",
    passed: false,
    frames: {},
    stops: [],
    timeline: [],
    documents: [],
    checks: {},
    launches: [],
  };
  let app,
    page,
    host,
    client,
    finish,
    stream,
    projectId,
    taskProject,
    taskId,
    threadId,
    turnId,
    taskRevision,
    requests = 0;
  const saveReport = () =>
    writeFile(join(evidence, "manifest.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
  const started = performance.now();
  const mark = (event) =>
    report.timeline.push({ event, ms: Math.round(performance.now() - started) });
  const snap = () => readDesktopSnapshot(page);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const call = (name, params) => callWorkbenchCommand(page, name, params);
  const manage = (operation, params = {}) =>
    call("manage", { projectId: taskProject, operation, ...params });
  const project = async () => (await snap()).projects.find((p) => p.root === workspace);
  const thread = async () => (await project())?.state?.threads?.[threadId];
  const frame = async (name) => {
    const path = name + ".png";
    const bytes = await page.screenshot({ path: join(evidence, path) });
    report.frames[name] = { path, sha256: sha(bytes) };
    mark(name);
  };
  const children = new Set();
  const sample = () => {
    const rows = run("/bin/ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 16 * 1024 * 1024 })
      .split("\n")
      .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
      .filter(Boolean);
    for (const [, pid, , cmd] of rows)
      if (cmd.includes(root + "/") || cmd.includes(install + "/")) children.add(Number(pid));
    let count;
    do {
      count = children.size;
      for (const [, pid, parent] of rows) if (children.has(+parent)) children.add(+pid);
    } while (count !== children.size);
    return [...children].filter(alive);
  };
  let samplingError;
  const timer = setInterval(() => {
    try {
      sample();
    } catch (error) {
      samplingError = error;
    }
  }, 500);
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (respondToSessionName(body, res) || respondToPromptPrediction(body, res)) return;
    requests++;
    stream = res;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      'data: {"choices":[{"index":0,"delta":{"content":"UPGRADE_HELD"},"finish_reason":null}]}\n\n',
    );
  });
  const ready = async () => {
    await page.getByTestId("areal-workbench").waitFor({ timeout: 90000 });
    await until(async () => (await snap()).connection?.state === "ready", "ready");
  };
  const launch = async (identity) => {
    const installed = await inspect(slot);
    assert.equal(installed.artifactSha, identity.artifactSha);
    ({ app, finish } = await launchObserved(installed.executable, env, root, report));

    const pid = app.process().pid;
    children.add(pid);
    const running = await app.evaluate(({ app }) => ({
      pid: process.pid,
      path: process.execPath,
      packaged: app.isPackaged,
      profile: app.getPath("userData"),
    }));
    assert.equal(running.pid, pid);
    assert.ok(running.packaged);
    assert.equal(running.path, installed.executable);
    assert.equal(await realpath(running.profile), env.AREAL_GUI_USER_DATA);
    page = await app.firstWindow();
    page.setDefaultTimeout(20000);
    await ready();
    host = await readFixtureHost(env);
    children.add(host.pid);
    client = new (require("@areal/client/node").HostClient)();
    await client.connect(registry);
    assert.equal(client.hostId, host.hostId);
    assert.equal(client.generation, host.generation);
    assert.equal(client.identity.pid, host.pid);
    const prior = report.launches;
    assert.ok(
      prior.every(
        (l) => l.pid !== pid && l.hostPid !== host.pid && l.generation !== host.generation,
      ),
    );
    prior.push({
      pid,
      hostPid: host.pid,
      generation: host.generation,
      path: running.path,
      artifactSha: installed.artifactSha,
    });
    // 只记原始请求身份。真实调用、参数、响应及退出逻辑均由包内客户端执行。
    await app.evaluate(
      ({ dialog, BrowserWindow }, args) => {
        const load = process.mainModule.require.bind(process.mainModule);
        const { HostClient } = load("@areal/client/node");
        const fs = load("node:fs");
        dialog.showMessageBox = async () => ({ response: 0 });
        const original = HostClient.prototype.stop;
        HostClient.prototype.stop = async function (requestId, generation, strategy) {
          fs.appendFileSync(
            args.record,
            JSON.stringify({ requestId, generation, strategy }) + "\n",
          );

          // 原包完成忙闲检查后，在原请求真正发出前交换包。只暂停时序，不替换请求或回执。
          if (args.hold) await new Promise((resolve) => (globalThis.releaseStop = resolve));
          return original.apply(this, arguments);
        };
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [args.workspace] });
        BrowserWindow.getAllWindows()[0].setSize(1440, 960);
      },
      { workspace, hold: prior.length === 1, record: join(root, host.generation + ".jsonl") },
    );
  };
  const loadedAssets = () =>
    page.evaluate(() => ({
      document: performance.timeOrigin,
      scripts: Array.from(document.scripts, (script) => script.src).filter(Boolean),
      styles: Array.from(document.styleSheets, (sheet) => sheet.href).filter(Boolean),
    }));
  const quit = async (candidate) => {
    await finish(page);
    const pid = app.process().pid,
      hostPid = host.pid,
      generation = host.generation;
    const status = await client.status();
    for (const p of status.projects)
      for (const id of [p.service?.hostPid, p.service?.corePid]) if (id) children.add(id);
    const child = app.process();
    await app.evaluate(requestUpgradeStop).catch((e) => {
      if (!/closed|destroyed/i.test(e.message)) throw e;
    });
    if (candidate) {
      await until(() => app.evaluate(() => !!globalThis.releaseStop), "original stop ready");
      const before = await loadedAssets();
      assert.ok(before.scripts.length && before.styles.length);
      await installCandidate({
        slot,
        next,
        original: host,
        current: await readFixtureHost(env),
        activity: await client.activity(),
        verify: async (path) =>
          assert.equal((await inspect(path)).artifactSha, candidate.artifactSha),
      });
      assert.deepEqual(await loadedAssets(), before);
      report.replacement = {
        hostPid,
        generation,
        appPid: pid,
        originalStopHeld: true,
        oldScripts: before.scripts.length,
        oldStyles: before.styles.length,
      };
      mark("replaced");
      await page.getByText("UPGRADE_HELD", { exact: true }).first().waitFor();
      await finish(page);
      assert.ok(alive(host.pid));
      await app.evaluate(() => globalThis.releaseStop());
    }
    client.close();
    await until(() => child.exitCode !== null || child.signalCode !== null, "natural exit");
    assert.equal(child.exitCode, 0);
    app = null;
    const sent = (await readFile(join(root, generation + ".jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].generation, generation);
    assert.equal(sent[0].strategy, "cancel");
    const stopRequestId = sent[0].requestId;
    assert.ok(stopRequestId);
    const reference = { kind: "stopHost", home: registry, hostId: host.hostId, ...sent[0] };
    const out = join(root, generation);
    await mkdir(out);
    await writeFile(join(out, "host-stop-reference.json"), JSON.stringify(reference));
    // 只查原请求。通用夹具清理在缺回执时可能另发停机，不能用于证明升级成功。
    const offline = await proveUpgradeStop(
      binary(slot),
      reference,
      require("../scripts/support/host-cleanup.cjs"),
    );
    await writeFile(join(out, "host-stop.json"), JSON.stringify(offline));
    await assertApplicationStopped(binary(slot), env, { pid, hostPid });
    const stopped = await json(join(registry, "host/stop.json"));
    assert.equal(stopped.generation, generation);
    assert.equal(stopped.requestId, stopRequestId);
    assert.equal(stopped.state, "completed");

    run("python3", [
      "-c",
      "import fcntl,sys; f=open(sys.argv[1],'r+'); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)",
      join(registry, "host.lock"),
    ]);
    await until(() => sample().length === 0, "old generation released all processes");
    report.stops.push({
      pid,
      hostPid,
      generation,
      stopRequestId,
      receipt: {
        requestId: offline.requestId,
        state: offline.state,
        generation: offline.generation,
      },
      lockReleased: true,
    });
  };
  const reopen = async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await until(
      () => app.evaluate(({ BrowserWindow }) => !BrowserWindow.getAllWindows()[0].isVisible()),
      "hidden",
    );
    await app.evaluate(({ app }) => app.emit("activate"));
    await until(
      () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
      "reopened",
    );
    const same = await readFixtureHost(env);
    assert.equal(same.pid, host.pid);
    assert.equal(same.generation, host.generation);
    assert.ok(alive(host.pid));
    assert.equal(client.hostId, host.hostId);
    assert.equal(client.generation, host.generation);
    await client.status();
  };
  const settings = async (write) => {
    await button("设置").click();
    await button("常规").click();
    const toggle = page.getByRole("switch", { name: "任务通知", exact: true });
    if (write) {
      assert.equal(await toggle.getAttribute("aria-checked"), "true");
      await toggle.click();
    }
    await until(
      async () =>
        (await snap()).library.settings.taskNotifications === false &&
        (await toggle.getAttribute("aria-checked")) === "false",
      "notification persisted",
    );
    assert.equal(
      (await json(join(env.AREAL_CORE_HOME, "library.json"))).settings.taskNotifications,
      false,
    );
    await button("返回应用").click();
  };
  const verify = async () => {
    await call("connect", { projectId, threadId, resumeScheduling: true });
    await call("open", { projectId, threadId });
    await until(
      async () => (await thread())?.turns?.some((t) => t.id === turnId && t.status === "completed"),
      "same completed turn",
    );
    await page.getByText("UPGRADE_HELD", { exact: true }).first().waitFor();
    const t = await manage("task", { taskId });
    assert.equal(t.id, taskId);
    assert.equal(t.paused, true);
    assert.equal(t.revision, taskRevision);
    await settings(false);
  };
  try {
    const old = await inspect(opts["old-app"]),
      current = await inspect(opts["new-app"]);
    Object.assign(report, {
      oldIdentity: old,
      identity: current,
      artifactSha: current.artifactSha,
      candidateRevision: current.candidateRevision,
      signed: current.signatureVerified,
    });
    checkPair(old, current);
    for (const dir of [env.HOME, env.TMPDIR, workspace]) await mkdir(dir, { mode: 0o700 });
    run("git", ["init", "-b", "main", workspace]);
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    await writeFile(
      env.AREAL_CORE_DESKTOP_CONFIG,
      JSON.stringify({
        profiles: [
          {
            id: "standard",
            revision: "v1",
            displayName: "Fixture",
            instructions: "Complete the requested fixture.",
            approvalTools: ["fs_create"],
          },
        ],
      }),
    );
    await writeFile(
      env.AREAL_CORE_CONFIG,
      'schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nname="Fixture"\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:' +
        server.address().port +
        '/v1/chat/completions"\nmodels=[{id="fixture",enabled=true}]\n',
    );
    run("/usr/bin/ditto", [old.app, slot]);
    run("/usr/bin/ditto", [current.app, next]);
    const staged = await inspect(next);
    assert.equal(staged.artifactSha, current.artifactSha);

    await launch(old);
    await settings(true);
    await button("不在项目中工作").click();
    await page.getByRole("menuitem", { name: "新建项目", exact: true }).click();
    await until(async () => (await project())?.state?.connected, "project");
    projectId = (await project()).id;
    const scratch = await call("projectless", { operation: "scratch" });
    taskProject = scratch.projectId;
    const requestId = randomUUID();
    const task = await manage("taskCreate", {
      requestId,
      cwd: join(scratch.cwd, "UPGRADE_PAUSED-" + requestId),
      mode: "scheduled",
      model: { providerId: "fixture", modelId: "fixture" },
      interactionMode: "interactive",
      objective: "UPGRADE_PAUSED",
      schedule: {
        at: Math.floor(Date.now() / 1000) + 3600,
        intervalSeconds: 3600,
        timeZone: "Asia/Shanghai",
      },
    });
    taskId = task.id;
    await manage("taskPause", { taskId, expectedRevision: task.revision });
    const paused = await manage("task", { taskId });
    assert.equal(paused.paused, true);
    taskRevision = paused.revision;
    await page.getByTestId("chat-input").fill("Keep this turn alive");
    await page.getByTestId("chat-send-button").click();
    await until(
      async () => stream && (await client.activity()).projects.some((p) => p.activeTurns > 0),
      "busy",
    );
    await page.getByText("UPGRADE_HELD", { exact: true }).first().waitFor();
    const active = Object.values((await project()).state.threads).find((t) =>
      t.turns?.some((turn) => turn.status === "inProgress"),
    );
    assert.ok(active, "original active thread");
    threadId = active.id;
    turnId = active.turns.at(-1).id;
    await frame("oldBusy");
    await reopen();
    assert.equal((await thread()).turns.at(-1).status, "inProgress");
    stream.end(
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
    await until(
      async () =>
        (await thread()).turns.some((t) => t.id === turnId && t.status === "completed") &&
        idle(await client.activity()),
      "idle",
    );
    await frame("oldIdle");
    await quit(current);
    await launch(current);
    await verify();
    await frame("newReady");
    await button("定时任务").click();
    await page.getByText("UPGRADE_PAUSED", { exact: true }).first().waitFor();
    await page.getByText("已暂停", { exact: true }).first().waitFor();
    await frame("newLazy");
    await reopen();
    await finish(page);
    await page.reload();
    await ready();
    await verify();
    mark("reconnected");
    await quit();
    await launch(current);
    await verify();
    await frame("restart");
    await quit();
    assert.equal(requests, 1);
    report.original = {
      projectId,
      taskProject,
      taskId,
      taskRevision,
      threadId,
      turnId,
      modelRequests: requests,
      paused: true,
      taskNotifications: false,
    };
    report.checks = {
      originalTurn: true,
      settings: true,
      pausedTask: true,
      samePath: report.launches.every((l) => l.path === report.launches[0].path),
      sameHostOnReopen: true,
      reconnected: true,
    };
    if (samplingError) throw samplingError;
    report.terminal = { state: "completed", survivors: sample() };
    checkUpgrade(report);
    report.passed = true;
  } catch (e) {
    report.firstFailure = {
      stage: report.timeline.at(-1)?.event ?? "launch",
      type: e.name,
      location: e.stack
        ?.split("\n")
        .find((l) => l.includes("packaged-upgrade-smoke.mjs:"))
        ?.trim(),
    };
    report.terminal = { state: "failed", survivors: null };
    try {
      report.terminal.survivors = sample();
    } catch {
      report.firstFailure.samplingFailed = true;
    }
    console.error(report.firstFailure);
    process.exitCode = 1;
  } finally {
    clearInterval(timer);
    if (!report.passed) await saveReport().catch(() => {});

    if (stream && !stream.writableEnded) stream.end("data: [DONE]\n\n");
    client?.close();
    if (app)
      await app
        .evaluate(({ dialog }) => {
          globalThis.releaseStop?.();
          dialog.showMessageBox = async () => ({ response: 1 });
        })
        .catch(() => {});
    if (app) await closeSmokeApplication(app).catch(() => {});
    if (!report.passed) {
      const remainingHost = await readFixtureHost(env).catch(() => null);
      if (remainingHost && alive(remainingHost.pid))
        await stopFixtureHost(binary(slot), registry, root).catch(() => {});
    }
    server.closeAllConnections();
    server.close();
    const remaining = sample();
    if (!remaining.length) {
      await makeFixtureDirectoriesWritable(root);
      await rm(root, { recursive: true });
      await makeFixtureDirectoriesWritable(install);
      await rm(install, { recursive: true });
    } else {
      report.passed = false;
      report.cleanupPending = remaining;
      process.exitCode = 1;
      console.error("cleanup pending", root, install, remaining);
    }
    await saveReport();
    console.log("packaged-upgrade", report.passed, join(evidence, "manifest.json"));
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
