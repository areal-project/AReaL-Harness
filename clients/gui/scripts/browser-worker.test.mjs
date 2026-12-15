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
  const hits = new Map();
  const site = createServer((req, res) => {
    hits.set(req.url, req.headers["user-agent"]);
    res.end("ready");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  t.after(() => site.close());

  const seen = new Set();
  async function exercise(t, pins, probe) {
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
      headed: true,
      displaySession: { AREAL_BROWSER_TEST_KEYCHAIN: "1" },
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
    const path = "/" + randomUUID();
    const navigation = await call("browser.page.command", {
      op: "navigate",
      url: "http://127.0.0.1:" + site.address().port + path,
    });
    assert.match(hits.get(path), /Chrome\//);
    const close = await call("browser.close", {}, navigation.next);
    assert.equal(close.cleanupConfirmed, true);
    await assert.rejects(stat(session), { code: "ENOENT" });
  }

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
