"use strict";
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { createInterface } = require("node:readline");
const { test } = require("node:test");

const source = String.raw`
#import <Foundation/Foundation.h>
#include <libproc.h>
#include <stdio.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc == 1) return puts(VERSION) < 0;
  if (argc == 4 && !strcmp(argv[1], "swap")) {
    if (!renamex_np(argv[2], argv[3], RENAME_SWAP)) return 0;
    perror("renamex_np");
    return 1;
  }
  char path[PROC_PIDPATHINFO_MAXSIZE];
  if (!strcmp(argv[1], "hold")) {
    int count = 0;
    while (getchar() != EOF) {
      if (proc_pidpath(getpid(), path, sizeof path) <= 0) return 1;
      printf("%d %d %s\n", getpid(), ++count, path);
      fflush(stdout);
    }
    return 0;
  }
  return 2;
}
`;

const executable = (bundle) => join(bundle, "Contents/MacOS/AReaLSmoke");

function makeBundle(run, bundle, version) {
  const binary = executable(bundle);
  const cli = join(bundle, "Contents/Resources/areal-core/bin/areal");
  for (const file of [binary, cli]) fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(
    join(bundle, "Contents/Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>org.areal.bundle-smoke</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>AReaLSmoke</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>`,
  );
  run(
    "/usr/bin/cc",
    ["-x", "objective-c", "-", "-framework", "Foundation", `-DVERSION="${version}"`, "-o", binary],
    source,
  );
  fs.copyFileSync(binary, cli);
  run("/usr/bin/codesign", ["--force", "--sign", "-", bundle]);
}

function verifyBundle(run, bundle, version) {
  run("/usr/bin/codesign", ["--verify", "--strict", bundle]);
  const { installedVersion } = require("../app/src/update/native-ready.cjs");
  const previous = process.resourcesPath;
  try {
    process.resourcesPath = join(bundle, "Contents/Resources");
    assert.equal(installedVersion(), version);
  } finally {
    if (previous === undefined) delete process.resourcesPath;
    else process.resourcesPath = previous;
  }
}

async function hold(t, binary, options, detached = false) {
  const child = spawn(binary, ["hold"], {
    ...options,
    detached,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let count = 0;
  // 同一条管道、递增计数和内核路径同时证明原进程仍在响应。
  async function ping() {
    child.stdin.write("?");
    assert.equal((await lines.next()).value, `${child.pid} ${++count} ${binary}`);
  }
  await ping();
  return {
    pid: child.pid,
    ping,
    async stop() {
      child.stdin.end();
      assert.deepEqual(await closed, [0, null]);
    },
  };
}

test(
  "local ad-hoc signed bundle swap",
  { skip: process.platform !== "darwin", timeout: 15000 },
  async (t) => {
    const { prepareNativeInstall } = require("../app/src/update/native-ready.cjs");
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "areal-bundle-swap-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const options = { cwd: root, env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin" } };
    const run = (file, args, input) =>
      execFileSync(file, args, {
        ...options,
        input,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 5000,
      });
    const installed = join(root, "AReaL Smoke.app");
    const candidate = join(root, "Candidate.app");
    const current = executable(installed);
    makeBundle(run, installed, "0.1.33");
    makeBundle(run, candidate, "0.1.34");
    verifyBundle(run, installed, "0.1.33");
    verifyBundle(run, candidate, "0.1.34");

    await t.test("native staging proceeds with a live unrelated bundle user", async (t) => {
      const occupant = await hold(t, current, options);
      const digest = createHash("sha256").update(fs.readFileSync(current)).digest("hex");
      const staged = join(root, "staged_runtime", digest, "areal-host-fixture");
      fs.mkdirSync(dirname(staged), { recursive: true });
      fs.copyFileSync(current, staged);
      const host = await hold(t, staged, options, true);
      const prepared = join(root, "Prepared.app");
      const updater = new EventEmitter();
      updater.checkForUpdates = () => {
        fs.renameSync(candidate, prepared);
        updater.emit("update-downloaded");
      };
      await prepareNativeInstall(updater);
      await occupant.ping();
      run(staged, ["swap", installed, prepared]);
      await host.ping();
      verifyBundle(run, installed, "0.1.34");
      verifyBundle(run, prepared, "0.1.33");
      assert.equal(run(current, []).trim(), "0.1.34");
      await host.ping();
      await occupant.stop();
      await host.stop();
    });
  },
);
