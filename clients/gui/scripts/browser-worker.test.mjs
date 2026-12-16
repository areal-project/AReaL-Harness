import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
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
const { serveModeB } = require("../packages/browser-automation/dist/modeBBroker.cjs");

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
  const longTitle = "x".repeat(511) + "🌍";
  const hits = new Map();
  const site = createServer((req, res) => {
    hits.set(req.url, req.headers["user-agent"]);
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
  const { workerEnvironment } = require("../packages/browser-automation/dist/modeBBroker.cjs");
  assert.deepEqual(
    workerEnvironment({
      headed: false,
      ephemeral: false,
      displaySession: { DISPLAY: "forbidden" },
    }),
    {},
  );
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
