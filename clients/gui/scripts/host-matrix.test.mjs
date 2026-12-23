import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  access,
  constants,
  copyFile,
  lstat,
  mkdir,
  realpath,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DesktopHostOwner, HostClient } from "@areal/client/node";
import { GuiSourceSession } from "@areal/client/gui-source";
import { readOfflineHostReceipt, waitReleased } from "./support/host-cleanup.cjs";
import { PINNED_NODE_VERSION } from "./browser-preflight.mjs";
import { resolveAcceptanceBinary } from "./support/acceptance-binary.mjs";
import { lockVerificationSlot } from "./verification-build.mjs";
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
  // 测试包没有发行签名。仅模拟暂存校验，身份和准入仍从真实 v1 Host 读取。
  await writeFile(
    verifier,
    `#!${process.execPath}
const {execFileSync} = require("node:child_process");
if (process.argv[2] !== "host" || process.argv[3] !== "ensure-running" || !process.argv.includes("--attach-only")) process.exit(1);
const status = JSON.parse(execFileSync(${JSON.stringify(binary)}, ["host", "status", "--json"]));
if (!status.admission.attachable || status.target.bundleDigest !== "${candidate.digest}" || status.target.version !== "${version}") process.exit(1);
console.log(JSON.stringify({outcome:"attached",target:{...status.target,executable:${JSON.stringify(executable)}}}));
`,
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

async function assertUnmanaged(home) {
  await assert.rejects(
    lstat(join(home, "host/service-install.json")),
    { code: "ENOENT" },
    "Unmanaged Host must not invoke the system service manager",
  );
}

async function generation({
  t,
  home,
  executable,
  packaged,
  verifier,
  cache,
  managed,
  previous,
  source,
}) {
  if (cache) process.env.AREAL_STAGED_RUNTIME_CACHE = cache;
  if (!managed) await assertUnmanaged(home);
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
    await owner.connect(client, home, verifier ?? packaged);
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
        await assert.rejects(oldOwner.connect(older, home, packaged), {
          code: "HOST_IDENTITY_CHANGED",
        });
        assert.equal(oldOwner.authenticated, false);
      } finally {
        older.close();
      }
      const lock = await exec(packaged, ["host", "launch-status"], { env, timeout: 5000 });
      assert.equal(JSON.parse(lock.stdout).available, false);
      await assertUnmanaged(home);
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

// 预构建路径只需要 Core/Runtime 闭包。先核验整套文件，再执行 CLI 核对嵌入的源码身份。
async function prebuiltHost(t, env) {
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const binary = resolve(env.AREAL_CORE_BIN || join(repo, "target/debug/areal"));
  const directory = await realpath(dirname(binary));
  assert.equal(basename(binary), "areal", "Expected an areal build");
  if (env.AREAL_RUNTIME_BIN)
    assert.equal(
      await realpath(env.AREAL_RUNTIME_BIN),
      join(directory, "areal-runtime"),
      "Runtime must belong to the selected Core build",
    );
  const receipt = join(directory, "verification-build.json");
  if ((await read(receipt)).deploymentDirectory !== undefined)
    t.after(await lockVerificationSlot(binary));
  const { stdout } = await exec(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      `
import json, sys
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
import verification as v
directory = Path(sys.argv[1])
receipt = json.loads((directory / v.RECEIPT).read_text())
v.check_files(directory, receipt)
print(json.dumps([v.source_input_hash(v.ROOT), receipt["inputHash"]]))
`,
      directory,
    ],
    { cwd: join(repo, "scripts") },
  );
  const [expected, recorded] = JSON.parse(stdout);
  assert.match(expected, /^[a-f0-9]{64}$/, "Missing checkout input hash");
  assert.equal(recorded, expected, "Core/Runtime inputs differ from checkout");
  const checked = await resolveAcceptanceBinary(repo, binary);
  const info = await exec(checked, ["build-info"], { timeout: 10000 });
  assert.equal(
    JSON.parse(info.stdout).inputHash,
    expected,
    "Embedded Core inputs differ from checkout",
  );
  return checked;
}

test("Node attaches across directories to the authoritative Rust Host", async (t) => {
  const tick = timer(t, "setup");
  assert.equal(process.versions.node, PINNED_NODE_VERSION);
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
  const binary = await prebuiltHost(t, original);
  tick("preflight");
  await matrix({ t, root, binary, source, tick, launch: generation });
});

async function matrix({ t, root, binary, source, tick, launch, platform = process.platform }) {
  const home = join(root, "host");
  await privateDir(join(home, "host"));
  const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url))).version;
  // 未托管的 host run 会根据安装标记调用系统服务管理器。暂存场景不能依赖前一场景清理。
  const stagedHome = join(root, "staged");
  await privateDir(join(stagedHome, "host"));
  const cached =
    platform === "darwin" ? await staged(root, stagedHome, binary, version) : undefined;
  // 前两代从原始目录启动，第三代交换目录，复用同一份调试程序副本。
  const executable = binary;
  const packaged = cached?.executable ?? (await copyCore(binary, join(root, "B")));
  await install(home, executable);
  tick("fixture");
  const fixture = { t, home, executable, packaged, source };
  let previous;
  await t.test("managed service owns A", async () => {
    previous = await launch({ ...fixture, managed: true });
  });
  await t.test("CLI successor fences stale and legacy clients and competing launches", async () => {
    assert.ok(previous);
    await rm(join(home, "host/service-install.json"));
    await launch({ ...fixture, managed: false, previous });
  });
  if (cached) {
    await t.test("staged Host owns its cached executable", async () => {
      await launch({ ...fixture, ...cached, home: stagedHome, packaged: binary, managed: false });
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
}

for (const failFirst of [false, true]) {
  test(`staged isolation with ${failFirst ? "failed" : "unselected"} managed sibling`, async (t) => {
    const root = await makeTempDir("ah-inert-");
    t.after(() => rm(root, { recursive: true, force: true }));
    const binary = join(root, "areal");
    await writeFile(binary, "inert");
    const failure = new Error("injected managed failure");
    const launches = [];
    const runner = {
      async test(name, run) {
        if (name.startsWith("managed") && failFirst) await assert.rejects(run(), failure);
        if (name.startsWith("staged")) await run();
      },
    };
    await matrix({
      t: runner,
      root,
      binary,
      source: {},
      tick: () => {},
      platform: "darwin",
      async launch({ home, managed }) {
        launches.push(managed);
        if (managed) {
          await assert.rejects(assertUnmanaged(home), { code: "ERR_ASSERTION" });
          await access(join(home, "host/service-install.json"));
          await save(join(home, "host/host.json"), { pid: 42 });
          throw failure;
        }
        for (const path of ["host/service-install.json", "service", "host/host.json"])
          await assert.rejects(access(join(home, path)), { code: "ENOENT" }, path);
      },
    });
    assert.deepEqual(launches, failFirst ? [true, false] : [false]);
  });
}
