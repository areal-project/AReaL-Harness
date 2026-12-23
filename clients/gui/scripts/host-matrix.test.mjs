import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  access,
  constants,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DesktopHostOwner, HostClient } from "@areal/client/node";
import { GuiSourceSession } from "@areal/client/gui-source";
import { readOfflineHostReceipt, waitReleased } from "../app/src/core/host-lifecycle.cjs";
import { checkBrowserPreflight, formatBrowserPreflight } from "./browser-preflight.mjs";
import { resolveAcceptanceBinary } from "./support/acceptance-binary.mjs";
import { makeTempDir } from "./support/temp.mjs";

function timer(t, label) {
  const durations = {};
  t.after(() => t.diagnostic(label + " (ms) " + JSON.stringify(durations)));
  let start = performance.now();
  return (step) => {
    const now = performance.now();
    durations[step] = Math.round(now - start);
    start = now;
  };
}

const exec = promisify(execFile);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const privateDir = (path) => mkdir(path, { recursive: true, mode: 0o700 });
const save = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
const read = async (path) => JSON.parse(await readFile(path, "utf8"));

async function copyCore(binary, directory) {
  await privateDir(directory);
  const path = join(directory, "areal");
  // macOS 上 Node 的 FICLONE 仍可能整文件复制。cp -c 优先克隆，跨卷时自动回退。
  if (process.platform === "darwin") await exec("/bin/cp", ["-c", binary, path]);
  else await copyFile(binary, path, constants.COPYFILE_FICLONE);
  return path;
}

// 只模拟已安装的描述文件，不向系统服务管理器注册。
async function install(home, executable) {
  const descriptor = join(home, "service");
  const contents = JSON.stringify([executable, "host", "run", "--managed"]);
  await writeFile(descriptor, contents, { mode: 0o600 });
  await save(join(home, "host/service-install.json"), {
    label: "matrix",
    home,
    executable,
    descriptor,
    descriptorDigest: sha(contents),
  });
}

// 从已选定缓存入口启动真实 Host。发行包签名由打包旅程验证，仅替代 B 端的签名检查回执。
async function staged(root, home, binary, version) {
  const cache = join(root, "cache");
  // 与 Rust staged_runtime/tests.rs 的最小资源清单对齐。浏览器只模拟就绪和 stdin 关闭。
  const work = join(cache, "building");
  const resources = join(work, "Contents/Resources");
  const entries = {};
  const pin = (path, sha256) => {
    entries[path] = { type: "file", sha256, executable: true };
    return sha256;
  };
  async function asset(path, data = {}) {
    const file = join(resources, path);
    await privateDir(dirname(file));
    const bytes = typeof data === "string" ? data : JSON.stringify(data);
    await writeFile(file, bytes, { mode: 0o700 });
    return pin(path, sha(bytes));
  }
  const core = "areal-core/bin/areal";
  await copyCore(binary, dirname(join(resources, core)));
  await asset("areal-core/manifest.json", {
    apiVersion: "areal.core.v1",
    files: {
      "bin/areal": pin(core, sha(await readFile(join(resources, core)))),
      "bin/areal-runtime": await asset("areal-core/bin/areal-runtime"),
      "bin/areal-runtime-fs": await asset("areal-core/bin/areal-runtime-fs"),
    },
  });
  const scripts = {
    node: `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`,
    provider: `const server = require("node:net").createServer(socket => socket.destroy());
require("node:readline").createInterface({input: process.stdin})
  .once("line", line => server.listen(JSON.parse(line).socket))
  .once("close", () => process.exit(0));`,
  };
  const pins = {};
  for (const [key, path] of Object.entries({
    runtime: "areal-browser-worker",
    node: "node",
    provider: "dist/modeBProvider.cjs",
    worker: "dist/modeBWorker.cjs",
    chromium: "Browser.app/Contents/MacOS/Google Chrome for Testing",
  }))
    pins[key] = { path, sha256: await asset("areal-browser/" + path, scripts[key]) };
  await asset("areal-browser/manifest.json", pins);
  for (const path of [
    "areal-browser/versions.json",
    "areal-browser/package.json",
    "areal-browser/playwright-core/package.json",
    "areal-gui/index.html",
    "desktop-build.json",
  ])
    await asset(path);
  const files = [];
  for (const path of ["src/host-runner.mjs", "node_modules/ws/package.json"])
    files.push({ path, sha256: await asset("areal-relay/" + path) });
  await asset("areal-relay/bundle.json", { version: "1", files });
  const web = async (path) => ({
    path,
    mime: "text/plain",
    sha256: await asset("areal-gui/" + path),
  });
  await asset("areal-gui/remote-assets.json", {
    schema: 1,
    entry: "remote.html",
    assets: [await web("remote.html")],
    worker: await web("remote-sw.js"),
  });
  const manifest = {
    protocol: 1,
    platform: process.arch === "arm64" ? "macos-aarch64" : "macos-x86_64",
    version,
    files: Object.fromEntries(
      Object.keys(entries)
        .sort()
        .map((path) => [path, entries[path]]),
    ),
  };
  await save(join(work, "manifest.json"), manifest);
  const candidate = { version, digest: sha(JSON.stringify(manifest)) };
  await rename(work, join(cache, candidate.digest));
  const leases = join(cache, "leases", candidate.digest);
  await privateDir(leases);
  await save(join(leases, sha(home) + ".lease"), candidate);
  await save(join(home, "runtime-selector.json"), { stable: candidate });
  const executable = join(cache, candidate.digest, "Contents/Resources", core);
  const verifier = join(root, "verify");
  const receipt = JSON.stringify({ version, bundleDigest: candidate.digest });
  await writeFile(
    verifier,
    `#!/bin/sh\n[ "$*" = "host verify-runtime" ] || exit 1\necho '${receipt}'\n`,
    { mode: 0o700 },
  );
  return { executable, verifier, cache };
}

// 用真实协商得到旧协议响应，不在客户端改写 Host 返回的身份。
class V1Client extends HostClient {
  request(method, params) {
    return super.request(method, method === "hello" ? { ...params, capabilities: [] } : params);
  }
}

async function generation({ t, home, executable, packaged, verifier, managed, previous, source }) {
  const tick = timer(t, managed ? "managed" : verifier ? "staged" : "cli");
  const env = { ...process.env, AREAL_HARNESS_HOME: home, AREAL_HARNESS_SERVICE_HOME: home };
  const child = spawn(executable, ["host", "run", ...(managed ? ["--managed"] : [])], {
    env,
    stdio: ["ignore", "ignore", "inherit"],
    timeout: 20000,
  });
  const exited = new Promise((resolve) => child.once("close", (...result) => resolve(result)));

  const client = new HostClient();
  const owner = new DesktopHostOwner(undefined, () => false);
  const descriptor = join(home, "host/host.json");
  try {
    await once(child, "spawn");
    while (true) {
      try {
        await access(descriptor);
        break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        assert.equal(child.exitCode ?? child.signalCode, null, "Host exited before discovery");
        await pause(10);
      }
    }
    tick("launch");
    await owner.connect(client, home, packaged);
    tick("connect");
    const { generation, hostId } = client;
    const { socketPath } = await read(descriptor);
    assert.equal(client.hello.pid, child.pid);
    assert.equal(owner.target.managed, managed);
    assert.equal(client.hello.stagedRuntime, !!verifier);
    const binary = await owner.authoritativeExecutable(verifier ?? packaged);
    assert.equal(binary, managed || verifier ? executable : undefined);
    assert.notEqual(dirname(executable), dirname(packaged));

    tick("authority");
    const session = new GuiSourceSession({
      home,
      source,
      binary,
      singletonHeld: true,
      requireAttached: true,
    });
    session.client = client;
    await session.publish();
    const options = {
      guiProfile: source.profile,
      home: source.coreHome,
      hostHome: home,
      harnessHome: source.legacyServiceHome,
      binary: packaged,
    };
    await assert.rejects(
      client.request("backend.credentialNames", { profile: source.profile, options }),
      { code: "invalidRequest", message: /Core executable is not the Host Core/ },
    );
    const prepared = await session.prepareNative(options, {});
    assert.equal(prepared.options.binary, binary);
    assert.equal(Object.hasOwn(prepared.options, "binary"), binary !== undefined);

    tick("binding");
    if (previous) {
      assert.equal(hostId, previous.hostId);
      assert.notEqual(generation, previous.generation);
      assert.throws(() => previous.owner.assertOwned(client), { code: "HOST_IDENTITY_CHANGED" });
      await assert.rejects(client.stop(randomUUID(), previous.generation, "cancel"), {
        code: "generationMismatch",
      });
      assert.deepEqual((await client.operation(previous.requestId)).operation, previous.receipt);
      await waitReleased(packaged, previous);
      const older = new V1Client();
      const oldOwner = new DesktopHostOwner(undefined, () => false);
      try {
        await oldOwner.connect(older, home, packaged);
        assert.equal(older.hello.stagedRuntime, undefined);
        await assert.rejects(oldOwner.authoritativeExecutable(packaged), {
          code: "HOST_IDENTITY_CHANGED",
        });
      } finally {
        older.close();
      }
      const lock = await exec(packaged, ["host", "launch-status"], { env, timeout: 5000 });
      assert.equal(JSON.parse(lock.stdout).available, false);
      const contender = exec(packaged, ["host", "run"], { env, timeout: 5000 });
      if (process.platform === "linux") await assert.rejects(contender, { code: 73 });
      else await contender;
      assert.equal((await read(descriptor)).pid, child.pid);
    }

    client.close();
    await client.connect(home);
    owner.assertOwned(client);
    assert.equal((await client.stopState()).state, "attachable");
    tick("fence-reconnect");
    const requestId = randomUUID();
    const reference = { home, hostId, generation, requestId, strategy: "cancel" };
    const receipt = await client.stop(requestId, generation, "cancel");
    assert.equal(receipt.state, "completed");
    assert.deepEqual(await exited, [0, null]);
    tick("stop-exit");
    await assert.rejects(access(descriptor), { code: "ENOENT" });
    await assert.rejects(access(socketPath), { code: "ENOENT" });
    assert.deepEqual(await readOfflineHostReceipt(packaged, reference), receipt);
    await waitReleased(packaged, reference);
    const run = await read(join(home, "host/service-run.json"));
    assert.equal(run.active, false);
    assert.equal(run.lastCleanExitHostId, hostId);
    assert.equal(run.lastCleanExitGeneration, generation);
    tick("cleanup");
    return { ...reference, owner, receipt };
  } finally {
    client.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  }
}

test("Node attaches across directories to the authoritative Rust Host", async (t) => {
  const tick = timer(t, "setup");
  const preflight = await checkBrowserPreflight({ mode: "electron" });
  assert.ok(preflight.passed, formatBrowserPreflight(preflight));
  tick("preflight");
  const root = await makeTempDir("ah-matrix-");
  t.after(async () => {
    const start = performance.now();
    await rm(root, { recursive: true, force: true });
    t.diagnostic("remove (ms) " + Math.round(performance.now() - start));
  });
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  const override = original.AREAL_CORE_BIN;
  const source = {
    profile: join(root, "profile"),
    coreHome: join(root, "core"),
    legacyServiceHome: join(root, "legacy"),
  };
  process.env = {
    HOME: root,
    PATH: original.PATH,
    TMPDIR: root,
    AREAL_CORE_USER_HOME: root,
    AREAL_CORE_HOME: source.coreHome,
    AREAL_GUI_USER_DATA: source.profile,
    AREAL_HARNESS_HOME: source.legacyServiceHome,
    AREAL_HARNESS_SERVICE_HOME: join(root, "host"),
  };
  const binary = await resolveAcceptanceBinary(
    fileURLToPath(new URL("../../../", import.meta.url)),
    override,
  );
  tick("resolve");
  const home = join(root, "host");
  await privateDir(join(home, "host"));
  const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url))).version;
  const cached =
    process.platform === "darwin" ? await staged(root, home, binary, version) : undefined;
  // 前两代从原始目录启动，第三代交换目录，复用同一份调试程序副本。
  const executable = binary;
  const packaged = cached?.executable ?? (await copyCore(binary, join(root, "B")));
  await install(home, executable);
  tick("fixture");
  const fixture = { t, home, executable, packaged, source };
  let previous;
  await t.test("managed service owns A", async () => {
    previous = await generation({ ...fixture, managed: true });
  });
  await t.test("CLI successor fences stale and legacy clients and competing launches", async () => {
    assert.ok(previous);
    await rm(join(home, "host/service-install.json"));
    await generation({ ...fixture, managed: false, previous });
  });
  if (process.platform === "darwin") {
    await t.test("staged Host owns its cached executable", async () => {
      process.env.AREAL_STAGED_RUNTIME_CACHE = cached.cache;
      await generation({ ...fixture, ...cached, packaged: binary, managed: false });
    });
  } else {
    await t.test("non-macOS Hosts reject staged runtime selection", async () => {
      await assert.rejects(
        exec(packaged, ["host", "stage-runtime"], {
          env: { ...process.env, AREAL_STAGED_RUNTIME_CACHE: join(root, "cache") },
        }),
        /staged runtime requires macOS/,
      );
    });
  }
});
