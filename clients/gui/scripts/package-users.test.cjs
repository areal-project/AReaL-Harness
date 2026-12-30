"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, dirname } = require("node:path");

test("native takeover keeps the old bundle fenced even if the updater exits", async (t) => {
  const fs = require("node:fs");
  const {
    acquireInstallFence,
    admitPackageLaunch,
    installMarker,
  } = require("../app/src/core/generated/install-fence.cjs");
  const root = await mkdtemp(join(tmpdir(), "native-takeover-"));
  const executable = join(root, "Product.app/Contents/MacOS/Product");
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, "");
  const marker = installMarker(executable);
  t.after(async () => {
    await rm(marker, { force: true });
    await rm(root, { recursive: true, force: true });
  });
  const fence = acquireInstallFence(executable, "0.1.40");
  fence.submit();
  fence.takeover();
  assert.throws(() => admitPackageLaunch(executable), { code: "LIFECYCLE_BLOCKED" });
  assert.throws(() => acquireInstallFence(executable, "0.1.40"), { code: "LIFECYCLE_BLOCKED" });
  assert.equal(
    JSON.parse(fs.readFileSync(marker, "utf8").trim().split("\n").at(-1)).phase,
    "nativeTakeover",
  );
  fs.renameSync(join(root, "Product.app"), join(root, "old.app"));
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, "");
  admitPackageLaunch(executable);
});

for (const scenario of ["symlink", "directory", "foreign owner", "file sync", "parent sync"]) {
  test("install fence handles " + scenario, async (t) => {
    const fs = require("node:fs");
    const {
      acquireInstallFence,
      admitPackageLaunch,
      installMarker,
    } = require("../app/src/core/generated/install-fence.cjs");
    const root = await mkdtemp(join(tmpdir(), "install-fence-"));
    const executable = join(root, "Product.app/Contents/MacOS/Product");
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, "");
    const marker = installMarker(executable);
    t.after(async () => {
      if (scenario === "directory") fs.rmdirSync(marker);
      else await rm(marker, { force: true });
      await rm(root, { recursive: true, force: true });
    });
    if (scenario.endsWith("sync")) {
      const sync = fs.fsyncSync;
      t.mock.method(fs, "fsyncSync", (fd) => {
        if (fs.fstatSync(fd).isDirectory() === (scenario === "parent sync"))
          throw new Error("injected sync failure");
        sync(fd);
      });
      assert.throws(() => acquireInstallFence(executable, "0.1.40"), /injected sync failure/);
      assert.equal(fs.existsSync(marker), false);
    } else {
      if (scenario === "symlink") fs.symlinkSync(executable, marker);
      if (scenario === "directory") fs.mkdirSync(marker);
      if (scenario === "foreign owner") {
        fs.writeFileSync(marker, "", { flag: "wx" });
        for (const method of ["lstatSync", "fstatSync"]) {
          const stat = fs[method];
          t.mock.method(fs, method, (...args) => {
            const entry = stat(...args);
            if (entry?.isFile()) entry.uid = typeof entry.uid === "bigint" ? 123456n : 123456;
            return entry;
          });
        }
      }
      assert.throws(() => acquireInstallFence(executable, "0.1.40"), { code: "LIFECYCLE_BLOCKED" });
    }
    admitPackageLaunch(executable);
  });
}

test("Electron main child process inventory requires install cleanup for every bundle user", async () => {
  const { readdir, readFile } = require("node:fs/promises");
  const root = join(__dirname, "../app/src");
  const ts = require("typescript");
  const inventory = {};
  const marker = /^(?:fork|spawn|ELECTRON_RUN_AS_NODE)$/;
  for (const file of await readdir(root, { recursive: true })) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || /(?:^|\/)(?:generated|build)\/|\.test\./.test(file))
      continue;
    const source = await readFile(join(root, file), "utf8");
    if (!/\b(?:fork|spawn|ELECTRON_RUN_AS_NODE)\b/.test(source)) continue;
    const sites = [];
    const visit = (node) => {
      if ((ts.isIdentifier(node) || ts.isStringLiteral(node)) && marker.test(node.text))
        sites.push(node.text);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
    if (sites.length) inventory[file] = sites;
  }
  // 无障碍工作进程由安装钩子等待退出。快捷键监听器执行系统程序，不占用应用包。
  assert.deepEqual(inventory, {
    "core/snapshots/SnapShotAccessibilityProcess.ts": ["fork", "ELECTRON_RUN_AS_NODE"],
    "core/snapshots/MacModifierPairShortcutProcess.ts": ["spawn"],
  });
  assert.match(
    await readFile(join(root, "core/snapshots/MacModifierPairShortcutProcess.ts"), "utf8"),
    /\.spawn\(\s*"\/usr\/bin\/osascript"/,
  );
  const main = await readFile(join(root, "core/main.cjs"), "utf8");
  assert.match(main, /beforePackageRelease:\s*\(\) => snapShots\?\.suspendForInstall\(\)/);
  assert.match(main, /afterPackageReleaseCanceled:\s*\(\) => snapShots\?\.resumeAfterInstall\(\)/);
});
