"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { finished } = require("node:stream/promises");
const { mkdtemp, mkdir, writeFile, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { stat } = require("node:fs/promises");
const { join, resolve } = require("node:path");

// 从实际打包消费者解析依赖，防止根目录提升掩盖旧版调用接口。
const appRequire = createRequire(resolve(__dirname, "../app/package.json"));
const electronBuilderRequire = createRequire(appRequire.resolve("electron-builder"));
const builderRequire = createRequire(electronBuilderRequire.resolve("app-builder-lib"));
const asar = builderRequire("@electron/asar");
const asarRequire = createRequire(builderRequire.resolve("@electron/asar"));
const universalRequire = createRequire(builderRequire.resolve("@electron/universal"));
const dirCompare = universalRequire("dir-compare");
const ejsRequire = createRequire(builderRequire.resolve("ejs"));
const jakeRequire = createRequire(ejsRequire.resolve("jake"));
const { FileList } = jakeRequire("filelist");

test("desktop resolves client Node entrypoints to built CommonJS", () => {
  for (const [entry, file, symbol] of [
    ["node", "host-client", "HostClient"],
    ["desktop-upgrade", "desktop-upgrade", "desktopBuildIdentity"],
    ["gui-source", "gui-source", "GuiSourceSession"],
  ]) {
    assert.equal(
      appRequire.resolve(`@areal/client/${entry}`),
      resolve(__dirname, `../packages/client/dist/node/${file}.cjs`),
    );
    assert.equal(typeof appRequire(`@areal/client/${entry}`)[symbol], "function");
  }
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "areal-packaging-deps-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  for (const [name, content] of Object.entries({
    "index.js": "module.exports = 42;\n",
    ".settings.json": "{}\n",
    "assets/image.txt": "image\n",
    "native/addon.node": "native fixture\n",
    "cache/ignored.txt": "cache\n",
  })) {
    const path = join(source, name);
    await mkdir(require("node:path").dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return { root, source };
}

test(
  "asar preserves archive contents and unpack file/directory matching",
  { timeout: 15000 },
  async (t) => {
    const { root, source } = await fixture(t);
    for (const options of [{}, { unpack: "*.node" }, { unpackDir: "**/assets" }]) {
      const archive = join(root, `fixture-${Object.keys(options).join() || "packed"}.asar`);
      // ASAR 返回尚未完成写入的流；读取内容前必须等待完成，避免读到尚未落盘的正文。
      await finished(await asar.createPackageWithOptions(source, archive, options));
      for (const name of ["index.js", ".settings.json", "assets/image.txt", "native/addon.node"]) {
        assert.deepEqual(asar.extractFile(archive, name), await readFile(join(source, name)));
      }
      assert.equal(
        Boolean(asar.statFile(archive, "native/addon.node").unpacked),
        Boolean(options.unpack),
      );
      assert.equal(
        Boolean(asar.statFile(archive, "assets/image.txt").unpacked),
        Boolean(options.unpackDir),
      );
      const destination = join(root, `extract-${Object.keys(options).join() || "packed"}`);
      asar.extractAll(archive, destination);
      const result = await dirCompare.compare(source, destination, { compareContent: true });
      assert.equal(result.same, true);
    }
  },
);

test("dir-compare keeps include/exclude, comma patterns and dotfile matching", async (t) => {
  const { root, source } = await fixture(t);
  const copy = join(root, "copy");
  await require("node:fs/promises").cp(source, copy, { recursive: true });
  await writeFile(join(copy, "cache/ignored.txt"), "different");
  const compare = (options) =>
    dirCompare.compare(source, copy, { compareContent: true, ...options });
  assert.equal((await compare({})).same, false);
  assert.equal((await compare({ excludeFilter: "ignored.txt" })).same, true);
  assert.equal((await compare({ includeFilter: "*.js,*.json" })).same, true);
  await writeFile(join(copy, ".settings.json"), "changed");
  assert.equal((await compare({ includeFilter: "*.json" })).same, false);
});

test("builder, universal and filelist retain their minimatch APIs", async (t) => {
  const { source } = await fixture(t);
  const { FileMatcher } = builderRequire("./fileMatcher");
  const filter = new FileMatcher(source, source, (value) => value, [
    "**/*",
    "!cache/**",
  ]).createFilter();
  assert.equal(
    filter(join(source, ".settings.json"), await stat(join(source, ".settings.json"))),
    true,
  );
  assert.equal(
    filter(join(source, "cache/ignored.txt"), await stat(join(source, "cache/ignored.txt"))),
    false,
  );
  const { Minimatch } = builderRequire("minimatch");
  assert.equal(new Minimatch("**/*.node", { dot: true }).match("native/addon.node"), true);
  assert.equal(
    universalRequire("minimatch").minimatch("native/addon.node", "*.node", { matchBase: true }),
    true,
  );
  const list = new FileList(join(source, "**/*.txt"));
  assert.deepEqual(
    list.toArray().sort(),
    [join(source, "assets/image.txt"), join(source, "cache/ignored.txt")].sort(),
  );
  assert.deepEqual((await asarRequire("glob").glob("**/*.node", { cwd: source })).sort(), [
    "native/addon.node",
  ]);
});

test("package build receipts reject changed inputs, corrupted outputs and failed builds", async (t) => {
  const { root } = await fixture(t);
  const { cachedBuild, withStaging, createTimings } = await import("./package-build.mjs");
  const output = join(root, "built");
  const receipt = join(root, "receipt.json");
  const timings = createTimings();
  let runs = 0;
  let input = "first";
  const build = () =>
    cachedBuild({
      receipt,
      input: async () => input,
      outputs: [output],
      build: async () => {
        runs++;
        await mkdir(output, { recursive: true });
        await writeFile(join(output, "app.js"), input);
      },
    });
  assert.equal((await timings.measure("cold", build)).reused, false);
  assert.equal((await build()).reused, true);
  await writeFile(join(output, "app.js"), "corrupt");
  assert.equal((await build()).reused, false);
  input = "second";
  assert.equal((await build()).reused, false);
  assert.equal(runs, 3);
  await assert.rejects(
    cachedBuild({
      receipt,
      input: async () => "third",
      outputs: [output],
      build: async () => {
        throw Error("failed build");
      },
    }),
    /failed build/,
  );
  input = "third";
  assert.equal((await build()).reused, false);
  let staging;
  await assert.rejects(
    withStaging(async (path) => {
      staging = path;
      throw Error("package failed");
    }),
    /package failed/,
  );
  await assert.rejects(stat(staging), { code: "ENOENT" });
  assert.ok(timings.stages[0].durationMs >= 0);
  assert.equal(timings.stages[0].status, "ok");
});

test("package timing records failed and successful intervals before and after execution", async () => {
  const { createTimings } = await import("./package-build.mjs");
  const events = [];
  const timings = createTimings((stage) => events.push({ ...stage }));
  assert.equal(
    timings.measureSync("copy", () => 7),
    7,
  );
  const failure = new Error("sign failed");
  await assert.rejects(
    timings.measure("sign", async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.throws(
    () =>
      timings.measureSync("verify", () => {
        throw failure;
      }),
    (error) => error === failure,
  );
  assert.deepEqual(
    events.map(({ name, status }) => [name, status]),
    [
      ["copy", "running"],
      ["copy", "ok"],
      ["sign", "running"],
      ["sign", "failed"],
      ["verify", "running"],
      ["verify", "failed"],
    ],
  );
  for (const stage of timings.stages) {
    assert.ok(Number.isFinite(Date.parse(stage.startedAt)));
    assert.ok(Date.parse(stage.completedAt) >= Date.parse(stage.startedAt));
    assert.ok(stage.durationMs >= 0);
  }
});

test("ensureRelayDependencies installs missing or mismatched deps in clean worktrees and reuses matching installs", async (t) => {
  const { root } = await fixture(t);
  const { ensureRelayDependencies } = await import("./package-build.mjs");
  const relayDir = join(root, "remote-relay");
  await mkdir(relayDir, { recursive: true });
  await writeFile(
    join(relayDir, "package.json"),
    JSON.stringify({ name: "relay", dependencies: { ws: "8.21.3" } }),
  );
  await writeFile(
    join(relayDir, "package-lock.json"),
    JSON.stringify({ packages: { "node_modules/ws": { version: "8.21.3" } } }),
  );

  let installCalls = 0;
  const fakeInstall = async (dir) => {
    installCalls++;
    await mkdir(join(dir, "node_modules/ws"), { recursive: true });
    await writeFile(
      join(dir, "node_modules/ws/package.json"),
      JSON.stringify({ name: "ws", version: "8.21.3" }),
    );
  };

  // 1. 干净 worktree 缺失 node_modules -> 触发安装
  assert.deepEqual(await ensureRelayDependencies(relayDir, fakeInstall), { reused: false });
  assert.equal(installCalls, 1);

  // 2. 版本一致 -> 直接复用（不重复安装）
  assert.deepEqual(await ensureRelayDependencies(relayDir, fakeInstall), { reused: true });
  assert.equal(installCalls, 1);

  // 3. 已安装版本漂移 -> 重新安装
  await writeFile(
    join(relayDir, "node_modules/ws/package.json"),
    JSON.stringify({ name: "ws", version: "8.0.0" }),
  );
  assert.deepEqual(await ensureRelayDependencies(relayDir, fakeInstall), { reused: false });
  assert.equal(installCalls, 2);
});
