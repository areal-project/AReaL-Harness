import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { EventEmitter, once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import {
  signBrowserTools,
  stageBrowser,
  verifyBrowserPins,
  writeBrowserPins,
} from "./browser-runtime.mts";

const require = createRequire(import.meta.url);
const { serveModeB } = require("../../../packages/browser-automation/dist/modeBBroker.cjs");

test("desktop stream startup requests a sharp frame without waiting for motion to settle", async (t) => {
  const { DesktopCast } = await import("../../../packages/browser-automation/src/modeBDesktop.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cdp = new EventEmitter();
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const stops = [];
  const captures = [];
  cdp.send = async (method, params) => {
    if (method === "Page.startScreencast") now += 200;
    if (method === "Page.stopScreencast") stops.push(now);
    if (method === "Page.captureScreenshot") captures.push(params.format);
    return { data: "" };
  };
  const cast = new DesktopCast();
  const viewport = { width: 800, height: 600, scale: 2 };
  await cast.pull(cdp, viewport, 1, "first");
  t.mock.timers.tick(16);
  await new Promise(setImmediate);
  assert.deepEqual(captures, ["png"]);
  t.mock.timers.tick(1500);
  assert.equal(stops.length, 1);
  assert.equal(cdp.listenerCount("Page.screencastFrame"), 0);
  await cast.pull(cdp, viewport, 1, "resumed");
  t.mock.timers.tick(16);
  await new Promise(setImmediate);
  assert.deepEqual(captures, ["png", "png"]);
  await cast.stop();
});

test("desktop resize waits for the previous screenshot to restore its viewport", async (t) => {
  const { DesktopCast } = await import("../../../packages/browser-automation/src/modeBDesktop.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const cdp = new EventEmitter();
  let width = 800;
  cdp.send = async (method) => {
    if (method !== "Page.captureScreenshot") return;
    const previous = width;
    started.resolve();
    await release.promise;
    width = previous;
    return { data: "" };
  };
  const cast = new DesktopCast();
  await cast.pull(cdp, { width, height: 600, scale: 2 }, 1, "stream");
  t.mock.timers.tick(140);
  await started.promise;
  const resize = async () => {
    await cast.stop();
    width = 720;
  };
  const pending = resize();
  await new Promise(setImmediate);
  assert.equal(width, 800);
  release.resolve();
  await pending;
  assert.equal(width, 720);
});

// 在测试副本封印前插入断言，使用真正的 Native 启动参数和 Node 权限模型。
function checkPermissions(workspace) {
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const { join, dirname } = require("node:path");
  const tmp = process.env.TMPDIR;
  assert.equal(dirname(tmp), process.cwd());
  const child = fs.mkdtempSync(join(tmp, "probe-"));
  fs.writeFileSync(join(child, "allowed"), "ok");
  for (const outside of [process.cwd(), process.env.HOME, "/tmp", workspace, tmp + "-sibling"]) {
    const path = join(outside, "forbidden-" + require("node:crypto").randomUUID());
    assert.equal(process.permission.has("fs.write", path), false);
    assert.throws(() => fs.writeFileSync(path, "denied"), {
      code: "ERR_ACCESS_DENIED",
      permission: "FileSystemWrite",
    });
  }
}

test("sealed browser worker confines Playwright artifacts to one session", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/ab-"));
  const workspace = join(root, "workspace");
  const scratch = join(root, "scratch");
  const resources = join(root, "Contents/Resources");
  const bundle = join(resources, "areal-browser");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(workspace);
  await mkdir(scratch, { mode: 0o700 });
  await stageBrowser(resources, "debug");
  await signBrowserTools({ directory: bundle, identity: "-", run: execFileSync, timestamp: false });
  const original = await verifyBrowserPins(bundle);
  await t.test("bundled Host claims, replenishes and switches standby", async () => {
    // 仅在隔离测试包中按真实目录布局运行 Host 测试入口，走正式 sibling 发现和哈希校验。
    const artifacts = execFileSync(
      "cargo",
      ["test", "--locked", "-p", "areal-host", "--lib", "--no-run", "--message-format=json"],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    const binary = artifacts
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((item) => item.target?.name === "areal_host" && item.executable);
    assert(binary);
    const bin = join(resources, "areal-core", "bin");
    await mkdir(bin, { recursive: true });
    const executable = join(bin, "areal");
    await copyFile(binary.executable, executable);
    const result = execFileSync(
      executable,
      ["--ignored", "--exact", "server::loopback::tests::bundled_browser_standby", "--nocapture"],
      { encoding: "utf8" },
    );
    assert.match(result, /test result: ok\. 1 passed/);
  });
  const longTitle = "x".repeat(511) + "🌍";
  const hits = new Map();
  const storageReports = new Map();
  const site = createServer((req, res) => {
    hits.set(req.url, req.headers["user-agent"]);
    if (req.url.startsWith("/storage/")) {
      res.setHeader("content-type", "text/html");
      return res.end(`<script>
        if (location.search === "?write") {
          localStorage.marker = "desktop";
          document.cookie = "marker=desktop; Max-Age=3600; Path=/";
        }
        fetch("/report/" + location.pathname.slice(9) + "?value=" + (localStorage.marker || ""));
      </script>`);
    }
    if (req.url.startsWith("/report/")) {
      const [id, value] = req.url.slice(8).split("?value=");
      storageReports.get(id)?.resolve([req.headers.cookie || "", value]);
      return res.end();
    }
    if (req.url === "/article") {
      res.setHeader("content-type", "text/html;charset=utf-8");
      return res.end("<title>" + longTitle + "end</title>");
    }
    if (req.url === "/desktop") {
      res.setHeader("content-type", "text/html;charset=utf-8");
      return res.end(`<title>Article A</title><body style="margin:0;height:4000px"><a style="position:fixed;right:0;top:0;padding:30px" href="/article">Next</a><input style="height:40px" type=password>
      <script>document.querySelector("input").oninput=e=>fetch("/typed/"+e.target.value.length+"/"+devicePixelRatio+"/"+innerWidth);onscroll=()=>{fetch("/scroll");document.body.animate([{backgroundColor:"red"},{backgroundColor:"blue"}],600)};</script>`);
    }
    res.end("ready");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  t.after(() => site.close());

  const seen = new Set();
  const other = join(root, "other");
  await mkdir(other);
  await t.test("blank standby is single-use, workspace fenced and reaped", async (t) => {
    const socket = join(root, "standby.sock");
    const generation = randomUUID();
    const pin = (key) => ({ ...original[key], path: join(bundle, original[key].path) });
    const workers = [];
    const events = channel("child_process");
    const observe = ({ process: child }) => {
      child.once("spawn", () => {
        if (child.spawnfile === pin("runtime").path && child.spawnargs.includes("--headless"))
          workers.push(child);
      });
    };
    events.subscribe(observe);
    t.after(() => events.unsubscribe(observe));
    const deployment = {
      generation,
      hostGeneration: () => generation,
      projectId: "a",
      workspaces: new Map([["b", other]]),
      workspace,
      scratch,
      principal: "local-desktop",
      headed: false,
      controlPorts: () => [1],
      node: pin("node"),
      worker: pin("worker"),
      chromium: pin("chromium"),
      runtime: pin("runtime").path,
      library: join(bundle, "playwright-core"),
      standbyTimeoutMs: 3000,
    };
    const stop = await serveModeB(socket, deployment);
    t.after(stop);
    const scope = { workspaceId: "a", providerGeneration: generation, serviceGeneration: "g" };
    let standbyEpoch = 0;
    async function call(method, fence = scope, params = {}) {
      if (method.startsWith("standby.")) fence = { ...fence, standbyEpoch: ++standbyEpoch };
      const socketClient = connect(socket);
      socketClient.setTimeout(30000, () => socketClient.destroy(Error(method)));
      socketClient.write(
        JSON.stringify({ method, generation, id: randomUUID(), fence, params }) + "\n",
      );
      let data = "";
      for await (const chunk of socketClient) data += chunk;
      assert.ok(data, method);
      return JSON.parse(data).result;
    }
    function tree(worker) {
      const rows = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
        .trim()
        .split("\n")
        .map((row) => row.trim().split(/\s+/).map(Number));
      const pids = new Set([worker.pid]);
      for (let previous = 0; previous !== pids.size;) {
        previous = pids.size;
        for (const [pid, parent] of rows) if (pids.has(parent)) pids.add(pid);
      }
      assert(pids.size >= 3);
      return [...pids];
    }
    function reaped(pids) {
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    async function prepare() {
      const before = workers.length;
      assert.equal((await call("standby.prepare")).confirmed, true);
      assert.equal(workers.length, before + 1);
      return workers.at(-1);
    }
    async function open(projectId, desktopStandby = true, serviceGeneration = "g", input = {}) {
      const fence = {
        page: {
          sessionId: randomUUID(),
          pageId: randomUUID(),
          providerGeneration: generation,
          target: { projectId, serviceGeneration, threadId: randomUUID() },
        },
        controlEpoch: 1,
        documentGeneration: 1,
        pageGeneration: 1,
      };
      const result = await call("browser.session.open", fence, {
        viewport: { width: 800, height: 600, scale: 2 },
        desktopStandby,
        ...input,
      });
      assert.equal(result.confirmed, true, JSON.stringify(result));
      return fence;
    }
    async function close(fence) {
      assert.equal((await call("browser.close", fence)).cleanupConfirmed, true);
    }
    const first = await prepare();
    const originalTree = tree(first);
    assert.equal((await call("standby.prepare")).confirmed, true);
    assert.equal((await call("standby.prepare", { ...scope, workspaceId: "b" })).confirmed, false);
    assert.equal(workers.length, 1);
    assert.equal((await call("browser.profile.query", scope, { op: "status" })).busy, false);
    const [a, b] = await Promise.all([open("a"), open("b")]);
    assert.equal(workers.length, 2);
    assert.equal(first.exitCode, null);
    await close(a);
    reaped(originalTree);
    await close(b);
    async function visit(project, expected, write = false, profileDomain) {
      const id = randomUUID();
      const report = Promise.withResolvers();
      storageReports.set(id, report);
      const initialUrl =
        "http://127.0.0.1:" + site.address().port + "/storage/" + id + (write ? "?write" : "");
      const fence = await open(project, !profileDomain, "g", { initialUrl, profileDomain });
      const timer = setTimeout(() => report.reject(Error("storage report timeout")), 5000);
      try {
        assert.deepEqual(await report.promise, expected);
      } finally {
        clearTimeout(timer);
        storageReports.delete(id);
        await close(fence);
      }
    }
    const desktop = ["marker=desktop", "desktop"];
    await visit("a", desktop, true);
    const privateTree = tree(await prepare());
    await visit("a", ["", ""], false, "a".repeat(64));
    reaped(privateTree);
    await prepare();
    await visit("b", ["", ""]);
    await visit("a", desktop);
    for (const args of [
      ["a", false],
      ["a", true, "next"],
    ]) {
      const cold = await prepare();
      const pids = tree(cold);
      await close(await open(...args));
      reaped(pids);
      assert.notEqual(workers.at(-1), cold);
    }
    const crashed = await prepare();
    const crashedTree = tree(crashed);
    // 只终止本次监督树内的 Chromium，要求监督端确认整棵树退出。
    const chrome = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
      .find(
        (match) =>
          crashedTree.includes(Number(match[1])) && match[2].startsWith(pin("chromium").path),
      );
    assert(chrome);
    process.kill(Number(chrome[1]), "SIGKILL");
    await close(await open("a"));
    reaped(crashedTree);
    for (const [op, expectedProfileGeneration] of [
      ["clearCache", 1],
      ["clearAll", 2],
    ]) {
      const pids = tree(await prepare());
      const reply = await call("browser.profile.command", scope, { op, expectedProfileGeneration });
      assert.equal(reply.profileGeneration, expectedProfileGeneration + 1);
      reaped(pids);
      await visit("a", op === "clearAll" ? ["", ""] : desktop);
    }
    const sleeping = tree(await prepare());
    assert.equal((await call("standby.retire")).cleanupConfirmed, true);
    reaped(sleeping);
    const idle = await prepare();
    const idleTree = tree(idle);
    await once(idle, "close", { signal: AbortSignal.timeout(10000) });
    reaped(idleTree);
    const shutdown = tree(await prepare());
    const partial = connect(socket);
    await once(partial, "connect");
    partial.write("{");
    const disconnected = once(partial, "close", { signal: AbortSignal.timeout(5000) });
    assert(await stop());
    await disconnected;
    reaped(shutdown);
    await assert.rejects(stat(socket), { code: "ENOENT" });

    // 临时资料允许同工作区并发，两个请求只能有一个领取原进程。
    const stopEphemeral = await serveModeB(socket, { ...deployment, ephemeral: true });
    t.after(stopEphemeral);
    const ready = await prepare();
    const before = workers.length;
    const concurrent = await Promise.all([open("a"), open("a")]);
    assert.equal(workers.length, before + 1);
    assert.equal(ready.exitCode, null);
    await Promise.all(concurrent.map(close));
    assert.equal(ready.exitCode, 0);
    assert(await stopEphemeral());
  });
  async function exercise(t, pins, probe, hidden = false, standalone = false) {
    const socket = join(root, randomUUID());
    const generation = randomUUID();
    const target = {
      projectId: randomUUID(),
      serviceGeneration: randomUUID(),
      threadId: randomUUID(),
    };
    const pin = (key) => ({ ...pins[key], path: join(bundle, pins[key].path) });
    const stop = await serveModeB(socket, {
      generation,
      projectId: target.projectId,
      workspaces: new Map([["other", other]]),
      hostGeneration: () => generation,
      workspace,
      scratch,
      principal: "local-desktop",
      headed: !hidden,
      controlPorts: () => [1],
      node: pin("node"),
      worker: pin("worker"),
      chromium: pin("chromium"),
      runtime: pin("runtime").path,
      library: join(bundle, "playwright-core"),
    });
    t.after(async () => assert(await stop()));
    const page = {
      target,
      providerGeneration: generation,
      sessionId: randomUUID(),
      pageId: randomUUID(),
    };
    const fence = { page, pageGeneration: 1, documentGeneration: 1, controlEpoch: 1 };
    async function call(method, params, current = fence) {
      const client = connect(socket);
      client.write(
        JSON.stringify({ id: randomUUID(), generation, fence: current, method, params }) + "\n",
      );
      let data = "";
      for await (const chunk of client) data += chunk;
      assert.ok(data, "Missing broker response for " + method);
      const { result } = JSON.parse(data);
      if (method !== "frame" && method !== "browser.capture")
        assert.equal(result.confirmed, true, JSON.stringify(result));
      return result;
    }
    await call("browser.session.open", { viewport: { width: 800, height: 600, scale: 1 } });
    const sessions = (await readdir(scratch)).filter((name) => name.startsWith("browser-"));
    assert.equal(sessions.length, 1);
    const session = join(scratch, sessions[0]);
    const tmp = join(session, "profile", "artifacts");
    assert(!seen.has(tmp));
    seen.add(tmp);
    assert.equal((await stat(tmp)).mode & 0o777, 0o700);
    const files = await readdir(tmp);
    assert(files.some((name) => name.startsWith("playwright-artifacts-")));
    if (probe) assert(files.some((name) => name.startsWith("probe-")));
    const path = hidden ? "/desktop" : "/" + randomUUID();
    const navigation = await call("browser.page.command", {
      op: "navigate",
      url: "http://127.0.0.1:" + site.address().port + path,
    });
    assert.match(hits.get(path), /Chrome\//);
    if (hidden) {
      assert.match(hits.get(path), /HeadlessChrome/);
      const send = (event) => call("desktopInput", event, navigation.next);
      await send({ kind: "resize", width: 480, height: 320 });
      const stream = { streamId: randomUUID(), codec: "hybrid" };
      const frame = () => call("frame", stream, navigation.next);
      async function until(fn) {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const value = await fn();
          if (value) return value;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.fail("missing desktop event");
      }
      const seen = new Set();
      const png = await until(async () => {
        const value = await frame();
        if (value.codec) seen.add(value.codec);
        return value.codec === "png" && value;
      });
      assert.ok(seen.has("jpeg"));
      assert.deepEqual([png.width, png.height], [960, 640]);
      assert.equal(Buffer.from(png.bytes, "base64").readUInt32BE(0), 0x89504e47);
      assert.equal((await frame()).idle, true);
      assert.equal((await call("frame", {}, navigation.next)).blocked, true);
      assert.equal(
        (await call("browser.capture", { mode: "viewport" }, navigation.next)).blocked,
        true,
      );
      for (const action of ["mousePressed", "mouseReleased"]) {
        await send({
          kind: "mouse",
          action,
          x: 14,
          y: 14,
          button: "left",
          buttons: action === "mousePressed" ? 1 : 0,
          clickCount: 1,
          modifiers: 0,
        });
      }
      await send({ kind: "insertText", text: "中文" });
      await until(() => hits.has("/typed/2/2/480"));
      const key = (action, code, key, keyCode, modifiers) =>
        send({ kind: "key", code, key, keyCode, modifiers, action, repeat: false });
      await key("rawKeyDown", "KeyA", "a", 65, 4);
      await key("keyUp", "KeyA", "a", 65, 4);
      for (const action of ["rawKeyDown", "char", "keyUp"]) await key(action, "KeyB", "b", 66, 0);
      await until(() => hits.has("/typed/1/2/480"));
      await frame();
      await send({ kind: "wheel", deltaX: 0, deltaY: 230, x: 200, y: 180, modifiers: 0 });
      await until(() => hits.has("/scroll"));
      const motion = [];
      await until(async () => {
        const value = await frame();
        if (value.codec === "jpeg") motion.push(performance.now());
        return motion.length > 1 && value.codec === "png";
      });
      t.diagnostic(
        `motion ${motion.length} JPEGs, ${Math.round(((motion.length - 1) * 1000) / (motion.at(-1) - motion[0]))} fps, PNG after ${Math.round(performance.now() - motion.at(-1))} ms`,
      );
      assert.equal((await frame()).idle, true);
      for (const action of ["mousePressed", "mouseReleased"]) {
        await send({
          kind: "mouse",
          action,
          x: 435,
          y: 25,
          button: "left",
          buttons: action === "mousePressed" ? 1 : 0,
          clickCount: 1,
          modifiers: 0,
        });
      }
      const changed = await until(async () => {
        const result = await frame();
        return result.changed && result;
      });
      navigation.next = {
        ...navigation.next,
        documentGeneration: changed.documentGeneration,
        controlEpoch: navigation.next.controlEpoch + 1,
      };
      await call("sync", {}, navigation.next);
      for (const op of [null, "back", "forward", "back"]) {
        if (op)
          navigation.next = (await call("browser.page.command", { op }, navigation.next)).next;
        const article = op !== "back";
        const metadata = await until(async () => {
          const nav = (await frame()).navigation;
          return nav?.title && nav;
        });
        assert.equal(new URL(metadata.url).pathname, article ? "/article" : "/desktop");
        assert.equal(metadata.title, article ? longTitle : "Article A");
        if (!standalone && article) {
          await new Promise((resolve) => setTimeout(resolve, 320));
          assert.equal((await frame()).navigation, undefined);
        }
        assert.equal(metadata.canGoBack, true);
        assert.equal(metadata.canGoForward, !article);
      }
      const idle = {
        workspaceId: "other",
        providerGeneration: generation,
        serviceGeneration: "g",
        standbyEpoch: 1,
      };
      assert.equal((await call("standby.prepare", {}, idle)).confirmed, true);
      const pending = (await readdir(scratch)).filter((name) => name.startsWith("browser-"));
      assert.equal(pending.length, 2);
      if (standalone) {
        const opened = await call("browser.profile.command", { op: "standalone" }, navigation.next);
        assert.equal(opened.standalone, true);
        assert.equal(opened.devtools, undefined);
        assert.equal(opened.next.pageGeneration, navigation.next.pageGeneration + 1);
        navigation.next = opened.next;
        assert.equal(
          (await call("browser.profile.command", { op: "standalone" }, opened.next)).standalone,
          true,
        );
      } else {
        const inspector = await call(
          "browser.profile.command",
          { op: "devtools" },
          navigation.next,
        );
        assert.equal(inspector.devtools, true);
        assert.equal(inspector.next.pageGeneration, navigation.next.pageGeneration + 1);
        const blocked = await call("frame", stream, inspector.next);
        assert.equal(blocked.blocked, true);
        assert.equal(blocked.navigation.inspecting, true);
        navigation.next = { ...inspector.next, controlEpoch: inspector.next.controlEpoch + 1 };
        await call("browser.control.release", {}, navigation.next);
        navigation.next = { ...navigation.next, controlEpoch: navigation.next.controlEpoch + 1 };
        await call("browser.control.take", {}, navigation.next);
        const resumed = await frame();
        assert.equal(resumed.navigation.inspecting, false);
        assert.ok(resumed.bytes || (await until(async () => (await frame()).bytes)));
      }
      for (const prior of pending)
        await assert.rejects(stat(join(scratch, prior)), { code: "ENOENT" });
    }
    const close = await call("browser.close", {}, navigation.next);
    assert.equal(close.cleanupConfirmed, true);
    await assert.rejects(stat(session), { code: "ENOENT" });
  }

  await t.test(
    "hidden desktop streams sharp frames, keeps tool pixels private and accepts input",
    (t) => exercise(t, original, false, true),
  );
  await t.test("explicit standalone login reopens the hidden profile without inspector", (t) =>
    exercise(t, original, false, true, true),
  );
  await t.test("sealed CDP attach, HTTP navigation and cleanup", (t) =>
    exercise(t, original, false),
  );
  await t.test("Node denies writes outside the private temporary directory", async (t) => {
    const worker = join(bundle, original.worker.path);
    const source = await readFile(worker, "utf8");
    await writeFile(
      worker,
      "(" + checkPermissions.toString() + ")(" + JSON.stringify(workspace) + ");\n" + source,
    );
    await exercise(t, await writeBrowserPins(bundle), true);
  });
});

test("hidden persistent Chromium needs no display or keychain environment", () => {
  const {
    workerEnvironment,
  } = require("../../../packages/browser-automation/dist/modeBBroker.cjs");
  assert.deepEqual(
    workerEnvironment({
      headed: false,
      ephemeral: false,
      displaySession: { DISPLAY: "forbidden" },
    }),
    {},
  );
});

test("standby refuses stale epochs and keeps unconfirmed cleanup under supervision", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/ab-epoch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socket = join(root, "provider.sock");
  const runtime = join(root, "probe.mjs");
  const launches = join(root, "launches");
  await writeFile(
    runtime,
    `#!${process.execPath}
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(launches)}, "start\\n");
process.stdout.write("READY\\n");
for await (const { id, method } of parse()) {
  const result = { confirmed: method !== "checkBlank" };
  console.log(JSON.stringify({ id, result }));
}
async function* parse() {
  for await (const line of createInterface({ input: process.stdin })) yield JSON.parse(line);
}
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );
  const generation = randomUUID();
  const pin = { path: runtime, sha256: "0".repeat(64) };
  const stop = await serveModeB(socket, {
    runtime,
    generation,
    projectId: "a",
    workspace: root,
    scratch: root,
    library: root,
    node: pin,
    worker: pin,
    chromium: pin,
    principal: "local-desktop",
    headed: false,
    hostGeneration: () => generation,
    controlPorts: () => [1],
    stopTimeoutMs: 300,
  });
  t.after(stop);
  async function call(method, standbyEpoch) {
    const target = { projectId: "a", threadId: "t", serviceGeneration: "g" };
    const fence =
      method === "browser.session.open"
        ? {
            page: {
              target,
              sessionId: randomUUID(),
              pageId: randomUUID(),
              providerGeneration: generation,
            },
          }
        : {
            workspaceId: "a",
            serviceGeneration: "g",
            providerGeneration: generation,
            standbyEpoch,
          };
    const client = connect(socket);
    client.write(
      JSON.stringify({
        method,
        generation,
        fence,
        id: randomUUID(),
        params: { desktopStandby: true },
      }) + "\n",
    );
    let data = "";
    for await (const chunk of client) data += chunk;
    return JSON.parse(data).result;
  }
  assert.equal((await call("standby.retire", 1)).cleanupConfirmed, true);
  assert.equal((await call("standby.prepare", 1)).confirmed, false);
  assert.equal((await call("standby.prepare", 2)).confirmed, true);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await call("browser.session.open"), {
      crashed: true,
      cleanupConfirmed: false,
    });
  }
  assert.equal((await call("standby.retire", 2)).cleanupConfirmed, false);
  assert.equal((await call("standby.prepare", 1)).confirmed, false);
  assert.equal(await readFile(launches, "utf8"), "start\n");
  assert.equal(await stop(), false);
});

test("serveModeB bounds hung worker startup and stop timeouts and cleans up child processes", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/ab-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socket = join(root, "provider.sock");
  const script = join(root, "hung-runtime.sh");
  // Ignore stdin EOF and SIGTERM so both startupTimeoutMs and stopTimeoutMs escalation are exercised.
  await writeFile(script, "#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 1; done\n", {
    mode: 0o700,
  });
  const generation = randomUUID();
  const projectId = randomUUID();
  const stop = await serveModeB(socket, {
    generation,
    projectId,
    workspace: root,
    scratch: root,
    principal: "local-desktop",
    headed: false,
    ephemeral: true,
    controlPorts: () => [1],
    runtime: script,
    node: { path: script, sha256: "0".repeat(64) },
    worker: { path: script, sha256: "0".repeat(64) },
    chromium: { path: script, sha256: "0".repeat(64) },
    library: root,
    startupTimeoutMs: 200,
    stopTimeoutMs: 300,
  });
  t.after(async () => {
    await stop();
  });
  const startedAt = Date.now();
  const reply = await new Promise((resolve, reject) => {
    const client = connect(socket);
    let data = "";
    client.on("error", reject);
    client.setEncoding("utf8").on("data", (chunk) => {
      data += chunk;
      if (data.endsWith("\n")) {
        client.end();
        resolve(JSON.parse(data));
      }
    });
    client.write(
      JSON.stringify({
        id: "open-hung",
        generation,
        method: "browser.session.open",
        fence: {
          page: {
            target: { projectId, threadId: "t1", serviceGeneration: "g1" },
            providerGeneration: generation,
            sessionId: randomUUID(),
            pageId: randomUUID(),
          },
          pageGeneration: 1,
          documentGeneration: 1,
          controlEpoch: 1,
        },
        params: { viewport: { width: 800, height: 600, scale: 1 } },
      }) + "\n",
    );
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(reply.result.crashed, true);
  assert.equal(reply.result.cleanupConfirmed, false);
  assert.ok(elapsedMs < 4000, `expected bounded startup+stop (<4000ms), took ${elapsedMs}ms`);
});

test("serveModeB waits for slow clean worker exit with detached descendant before admitting next thread on persistent workspace", async (t) => {
  const root = await realpath(await mkdtemp("/tmp/ab-slow-clean-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socket = join(root, "provider.sock");
  const childPidFile = join(root, "detached-child.pid");
  const script = join(root, "slow-clean-runtime.mjs");
  await writeFile(
    script,
    `#!${process.execPath}
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const detached = spawn(${JSON.stringify(process.execPath)}, ["-e", "setTimeout(() => {}, 30000)"], {
  detached: true,
  stdio: "ignore",
});
writeFileSync(${JSON.stringify(childPidFile)}, String(detached.pid));
process.stdout.write("READY\\n");

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  if (req.method === "browser.session.open") {
    process.stdout.write(JSON.stringify({ id: req.id, result: { confirmed: true, next: req.fence } }) + "\\n");
  }
});
process.stdin.on("end", () => {
  // Exceeds legacy 2s broker stop timeout, stays inside the Rust supervisor 6.5s reap budget and broker 7.2s grace.
  setTimeout(() => {
    try {
      process.kill(-detached.pid, "SIGTERM");
    } catch {}
    try {
      process.kill(detached.pid, "SIGTERM");
    } catch {}
    setTimeout(() => {
      process.stdout.write("CLEAN\\n");
      process.exit(0);
    }, 100);
  }, 2300);
});
`,
    { mode: 0o700 },
  );
  const generation = randomUUID();
  const projectId = randomUUID();
  const sendRpc = (payload) =>
    new Promise((resolve, reject) => {
      const client = connect(socket);
      let data = "";
      client.on("error", reject);
      client.setEncoding("utf8").on("data", (chunk) => {
        data += chunk;
        if (data.endsWith("\n")) {
          client.end();
          resolve(JSON.parse(data));
        }
      });
      client.write(JSON.stringify(payload) + "\n");
    });

  // Intentionally use default stopTimeoutMs (9000ms) with persistent workspace (ephemeral: false).
  const stop = await serveModeB(socket, {
    generation,
    projectId,
    workspace: root,
    scratch: root,
    principal: "local-desktop",
    headed: false,
    ephemeral: false,
    hostGeneration: () => generation,
    controlPorts: () => [1],
    runtime: script,
    node: { path: script, sha256: "0".repeat(64) },
    worker: { path: script, sha256: "0".repeat(64) },
    chromium: { path: script, sha256: "0".repeat(64) },
    library: root,
  });
  let stopped = false;
  t.after(async () => {
    if (!stopped) await stop();
  });

  const makeFence = (threadId) => ({
    page: {
      target: { projectId, threadId, serviceGeneration: "g1" },
      providerGeneration: generation,
      sessionId: randomUUID(),
      pageId: randomUUID(),
    },
    pageGeneration: 1,
    documentGeneration: 1,
    controlEpoch: 1,
  });

  const fenceA = makeFence("thread-a");
  const openA = await sendRpc({
    id: "open-a",
    generation,
    method: "browser.session.open",
    fence: fenceA,
    params: { viewport: { width: 800, height: 600, scale: 1 } },
  });
  assert.equal(openA.result.confirmed, true);
  const detachedPid = Number((await readFile(childPidFile, "utf8")).trim());
  assert.ok(Number.isInteger(detachedPid) && detachedPid > 0);
  // Detached descendant is alive while session A is open.
  process.kill(detachedPid, 0);

  const closeStarted = Date.now();
  const closeA = await sendRpc({
    id: "close-a",
    generation,
    method: "browser.close",
    fence: fenceA,
    params: {},
  });
  const closeElapsed = Date.now() - closeStarted;
  assert.equal(closeA.result.confirmed, true);
  assert.equal(closeA.result.cleanupConfirmed, true);
  assert.ok(closeElapsed >= 2200, `expected slow clean exit >=2200ms, got ${closeElapsed}ms`);
  // Detached descendant must be dead once CLEAN is reported.
  let descendantAlive = true;
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(detachedPid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch (err) {
      if (err && err.code === "ESRCH") {
        descendantAlive = false;
        break;
      }
    }
  }
  assert.equal(descendantAlive, false, `detached descendant pid=${detachedPid} must be reaped`);

  // A fresh thread on the SAME persistent workspace is admitted immediately after CLEAN.
  const fenceB = makeFence("thread-b");
  const openB = await sendRpc({
    id: "open-b",
    generation,
    method: "browser.session.open",
    fence: fenceB,
    params: { viewport: { width: 800, height: 600, scale: 1 } },
  });
  assert.equal(openB.result.confirmed, true);
  const detachedPidB = Number((await readFile(childPidFile, "utf8")).trim());
  assert.notEqual(detachedPidB, detachedPid);

  stopped = true;
  const brokerCleaned = await stop();
  assert.equal(brokerCleaned, true);
  let descendantBAlive = true;
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(detachedPidB, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch (err) {
      if (err && err.code === "ESRCH") {
        descendantBAlive = false;
        break;
      }
    }
  }
  assert.equal(
    descendantBAlive,
    false,
    `second detached descendant pid=${detachedPidB} must be reaped`,
  );
});
