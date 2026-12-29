"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, writeFile, realpath, rm, symlink } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, dirname } = require("node:path");
const { promisify } = require("node:util");
const childProcess = require("node:child_process");

async function fixture(t, scenario = "main") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "areal-package-users-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = join(root, "AReaL Harness GUI.app");
  const executable = join(bundle, "Contents/MacOS/AReaL Harness GUI");
  const main = join(
    bundle,
    "Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler",
  );
  const service = join(
    bundle,
    "Contents/Frameworks/AReaL Harness Service.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler",
  );
  const cli = join(bundle, "Contents/Resources/areal-core/bin/areal");
  for (const path of [executable, main, service, cli]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "fixture");
  }
  const profile = join(root, "own profile"),
    home = join(root, "own backend");
  const databases = [
    join(profile, "diagnostics/main-crashes"),
    join(home, "diagnostics/desktop-crashes"),
    join(root, "other profile/diagnostics/main-crashes"),
  ];
  for (const path of databases) await mkdir(path, { recursive: true });
  const alias = join(root, "bundle alias.app");
  await symlink(bundle, alias);
  const external = join(root, "staged", "areal");
  await mkdir(dirname(external));
  await writeFile(external, "runtime");
  const relay = join(bundle, "Contents/Resources/areal-relay/node");
  await mkdir(dirname(relay));
  await writeFile(relay, "relay");
  const helper =
    scenario === "child host"
      ? cli
      : scenario === "child relay"
        ? relay
        : scenario === "outside"
          ? external
          : scenario === "unknown"
            ? join(root, "gone")
            : scenario === "service"
              ? service
              : scenario === "cli"
                ? cli
                : scenario === "alias"
                  ? join(
                      alias,
                      "Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler",
                    )
                  : main;
  const database =
    scenario === "service" || scenario === "crossed"
      ? databases[1]
      : scenario === "foreign"
        ? databases[2]
        : databases[0];
  const uid = process.getuid?.() ?? 0,
    pid = 2147483001;
  const started = "Fri Oct 30 12:00:00 2026";
  const row = (
    path,
    time = started,
    user = uid,
    parent = scenario.startsWith("child") ? process.pid : 1,
  ) => pid + " " + parent + " " + user + " " + time + " " + path + "\n";
  let command = helper + " --monitor-self --database=" + database + " --annotation=prod=AReaL";
  if (scenario === "duplicate") command += " --database=" + database;
  if (scenario === "quoted") command = helper + ' --database="' + database + '"';
  if (scenario === "missing") command = helper + " --monitor-self";
  const lookups = [];
  const holder = {};
  const delays = [];
  const holderRow = (time, user = holder.uid, path = holder.executable) =>
    row(path, time, user, holder.parent);
  let scans = 0;
  const original = childProcess.execFile;
  const fake = () => {};
  fake[promisify.custom] = async (_file, args) => {
    const system = (path) =>
      process.getuid && require("node:fs").existsSync(path) ? path : external;
    const rows = [
      [392, 1, 0, "Ss", "autofsd", system("/usr/libexec/autofsd")],
      [838, 1, 0, "Ss", "automountd", system("/usr/libexec/automountd")],
      [
        1051,
        1049,
        uid,
        "S+",
        "-/bin/zsh",
        ["kernel child", "repair child"].includes(scenario) ||
        (scenario === "late holder" && scans === 2)
          ? cli
          : system("/bin/zsh"),
      ],
      [1052, 1049, uid, "S", join(root, "deleted-temp"), null],
    ];
    if (_file === "/usr/sbin/lsof") {
      const mapped =
        scenario === "deleted alias"
          ? cli
          : scenario === "only dyld"
            ? "/usr/lib/dyld"
            : join(root, "deleted-temp");
      return { stdout: "p1052\0\nftxt\0n" + mapped + "\0\nftxt\0n/usr/lib/dyld\0\n", stderr: "" };
    }
    if (args[1] === "executable-paths" || _file === "/usr/bin/osascript") {
      lookups.push(_file);
      if (holder.uid === 0 && --holder.rootScans === 0) {
        delete holder.uid;
        if (holder.shipIt) holder.executable = holder.shipIt;
      }
      if (holder.executable) return { stdout: JSON.stringify({ [pid]: holder.kernel }) };
      if (scenario === "broken binary" && _file === cli)
        throw Object.assign(new Error(), { code: "ENOENT" });
      if (scenario === "no lookup") throw new Error("unavailable");
      return {
        stdout: JSON.stringify(Object.fromEntries(rows.map(([pid, , , , , path]) => [pid, path]))),
        stderr: "",
      };
    }
    if (args.includes("-p")) {
      if (holder.shipIt && args.at(-1).includes("stat="))
        return { stdout: holderRow("S " + started) };
      const detail = rows.find(([pid]) => String(pid) === args[args.indexOf("-p") + 1]);
      if (detail)
        return {
          stdout: detail.slice(0, 4).join(" ") + " " + started + " " + detail[4] + "\n",
          stderr: "",
        };
    }
    if (args.includes("-axo")) {
      scans++;
      if (holder.executable) {
        // SnapShot 的 fork 使用主程序作为 execPath，ps 中只看得到同包的直接子进程。
        const worker = holder.snapshot
          ? [pid + 1, process.pid, uid, started, executable].join(" ") + "\n"
          : "";
        return { stdout: holderRow() + worker + (holder.workers ?? "") };
      }
      return {
        stdout:
          scenario === "unparsed"
            ? "unparsed " + helper
            : row(helper, started, scenario === "uid" ? uid + 1 : uid) +
              (scenario === "system uid"
                ? "2147483002 1 -2 Fri Oct 30 12:00:00 2026 /usr/bin/true\n"
                : "") +
              ([
                "macos system",
                "deleted alias",
                "only dyld",
                "kernel child",
                "repair child",
                "late holder",
                "broken binary",
                "no lookup",
              ].includes(scenario)
                ? rows
                    .map(
                      ([pid, parent, uid, , comm]) =>
                        [pid, parent, uid, started, comm].join(" ") + "\n",
                    )
                    .join("")
                : ""),
        stderr: "",
      };
    }
    if (holder.executable && holder.psError) throw holder.psError;
    if (holder.executable)
      return { stdout: holderRow(holder.started, holder.afterUid, holder.afterExecutable) };
    if (args.at(-1).endsWith("args="))
      return { stdout: row(command, started, scenario === "uid" ? uid + 1 : uid), stderr: "" };
    return {
      stdout: row(helper, scenario === "changed" ? "Fri Oct 30 12:00:01 2026" : started),
      stderr: "",
    };
  };
  const path = require.resolve("../app/src/update/package-users.cjs");
  childProcess.execFile = fake;
  delete require.cache[path];
  const { assertPackageUsersReleased, releasePackageForInstall } = require(path);
  childProcess.execFile = original;
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    delete require.cache[path];
  });
  return {
    run: (runtime) =>
      assertPackageUsersReleased({ packaged: true, executable, profile, home, runtime }),
    release: (repair = true, backend) =>
      releasePackageForInstall({
        backend,
        offline: true,
        sleep: async (ms) => {
          delays.push(ms);
        },
        repair,
        packaged: true,
        executable,
        profile,
        home,
      }),
    lookups,
    delays,
    holder,
    bundle,
    executable,
    cli,
    external,
    pid,
  };
}

for (const scenario of [
  "own",
  "exec after lookup",
  "uid after lookup",
  "snapshot with ShipIt",
  "snapshot after ShipIt exit",
  "launchd",
  "launchd before exec",
  "launchd with workers",
  "launchd without kernel proof",
  "persistent root",
  "gone before kernel",
  "live without kernel",
  "same start but root without kernel",
  "reused without kernel",
  "denied without kernel",
  "early",
  "foreign",
  "misplaced",
  "escape",
  "spoof",
  "unknown",
  "reused",
  "cli",
  "gui",
  "uid",
  "parent",
  "exited",
  "denied",
  "ps failure",
  "alias",
]) {
  test("native package recheck with ShipIt: " + scenario, async (t) => {
    if (process.getuid() === 0) t.mock.method(process, "getuid", () => 501);
    const f = await fixture(t);
    const framework = "Contents/Frameworks/Squirrel.framework";
    const local = join(f.bundle, framework);
    const shipIt = join(local, "Resources/ShipIt");
    const foreign = join(dirname(f.bundle), "Other.app", framework, "Resources/ShipIt");
    const misplaced = join(f.bundle, "Contents/Resources/ShipIt");
    const actual = join(local, "Versions/A/Resources/ShipIt");
    for (const file of [actual, foreign]) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "fixture");
    }
    await symlink(
      scenario === "escape" ? dirname(foreign) : "Versions/A/Resources",
      join(local, "Resources"),
    );
    if (scenario === "misplaced") await writeFile(misplaced, "fixture");
    const occupant = { foreign, misplaced, cli: f.cli, gui: f.executable }[scenario] ?? shipIt;
    const recheck = await f.release(false);
    f.holder.executable = occupant;
    f.holder.kernel =
      scenario === "unknown" ? null : scenario === "spoof" ? foreign : await realpath(occupant);
    if (scenario.includes("kernel")) f.holder.kernel = undefined;
    if (scenario === "gone before kernel") f.holder.psError = { code: 1, stderr: "" };
    if (scenario === "denied without kernel")
      f.holder.psError = { code: 1, stderr: "permission denied" };
    if (scenario === "same start but root without kernel") f.holder.afterUid = 0;
    if (scenario === "reused" || scenario === "reused without kernel")
      f.holder.started = "Fri Oct 30 12:00:01 2026";
    if (scenario === "uid") f.holder.uid = process.getuid() + 1;
    if (scenario === "parent") f.holder.parent = process.pid;
    if (scenario === "exited") f.holder.psError = { code: 1, stderr: "" };
    if (scenario === "denied") f.holder.psError = { code: 1, stderr: "permission denied" };
    if (scenario === "ps failure") f.holder.psError = { code: "EACCES", stderr: "" };
    if (scenario === "foreign") await f.run();
    else await assert.rejects(f.run(), { code: "LIFECYCLE_BLOCKED" });
    // 准备前是外包进程，准备后同一 PID 变为本包 ShipIt，最后按 -p 复核身份。
    const snapshot = scenario.startsWith("snapshot ");
    const changed = snapshot || scenario.endsWith("after lookup");
    if (scenario !== "early") f.holder.executable = changed ? foreign : "";
    const path = require.resolve("../app/src/update/controller.cjs");
    delete require.cache[path];
    t.after(() => delete require.cache[path]);
    const { createUpdater } = require(path);
    const { githubFeedUrl, githubReleaseUrl } = require("../app/src/update/config.cjs");
    const url = githubReleaseUrl + "/gui-v0.1.41/AReaLHarness-0.1.41-macos-arm64.zip";
    const files = [{ url, size: 123, sha512: Buffer.alloc(64).toString("base64") }];
    const native = t.mock.fn(async () => {
      f.holder.executable = occupant;
      f.holder.snapshot = snapshot;
      if (scenario.startsWith("launchd ")) {
        // 总览采到 launchd 的临时身份，内核路径查询和按 PID 复查时已经完成 exec 和降权。
        f.holder.executable = "(launchd)";
        f.holder.uid = 0;
        f.holder.rootScans = 1;
        f.holder.shipIt = shipIt;
        if (scenario === "launchd without kernel proof") f.holder.kernel = undefined;
        if (scenario === "launchd with workers") {
          f.holder.snapshot = true;
          f.holder.workers = "";
          for (const [index, name] of ["areal-core", "areal-browser-worker", "other"].entries()) {
            const file = join(dirname(f.cli), name);
            await writeFile(file, "fixture");
            f.holder.workers +=
              [f.pid + 2 + index, 1, process.getuid(), "Fri Oct 30 12:00:00 2026", file].join(" ") +
              "\n";
          }
        }
      }
      if (scenario === "exec after lookup") f.holder.afterExecutable = f.executable;
      if (scenario === "uid after lookup") f.holder.afterUid = process.getuid() + 1;
      if (scenario === "snapshot after ShipIt exit") f.holder.psError = { code: 1, stderr: "" };
      if (scenario === "launchd" || scenario === "persistent root") {
        f.holder.uid = 0;
        f.holder.rootScans = scenario === "launchd" ? 3 : Infinity;
      }
    });
    const updater = Object.assign(new (require("node:events").EventEmitter)(), {
      setFeedURL() {},
      checkForUpdates: async () => ({ updateInfo: { version: "0.1.41", files } }),
      downloadUpdate: async () => {},
      quitAndInstall: t.mock.fn(),
    });
    let blocked;
    const onState = t.mock.fn();
    const controller = createUpdater({
      updater,
      config: { feedUrl: githubFeedUrl },
      version: "0.1.40",
      arch: "arm64",
      bundleExecutable:
        scenario === "alias"
          ? join(dirname(f.bundle), "bundle alias.app/Contents/MacOS/AReaL Harness GUI")
          : f.executable,
      onState,
      hasWork: async () => false,
      prepareInstall: async () => ({
        clientQuitPrepared: true,
        packageUsersReleased: true,
        hostStopped: true,
        recheckPackage: () =>
          recheck().catch((error) => {
            blocked = error;
            throw error;
          }),
      }),
      prepareNativeInstall: native,
    });
    const { installMarker } = require("../app/src/update/package-users.cjs");
    const marker = installMarker(f.executable);
    t.after(() => rm(marker, { force: true }));
    t.after(controller.stopObservingExit);
    await controller.check();
    assert.equal((await controller.download()).status, "ready");
    const result = await controller.install();
    const allowed = [
      "own",
      "launchd",
      "launchd before exec",
      "foreign",
      "exited",
      "alias",
      "gone before kernel",
    ].includes(scenario);
    if (scenario === "launchd with workers") {
      assert.deepEqual(blocked?.blockers, [
        { pid: f.pid + 1, parent: process.pid, uid: process.getuid(), name: "AReaL Harness GUI" },
        { pid: f.pid + 2, parent: 1, uid: process.getuid(), name: "areal-core" },
        { pid: f.pid + 3, parent: 1, uid: process.getuid(), name: "areal-browser-worker" },
        { pid: f.pid + 4, parent: 1, uid: process.getuid(), name: "other" },
      ]);
    }
    if (scenario === "launchd without kernel proof") {
      assert.deepEqual(blocked?.blockers, [{ pid: f.pid, parent: 1, uid: 0, name: "(launchd)" }]);
      assert.deepEqual(f.delays, []);
    }
    if (scenario === "launchd before exec") {
      assert.equal(blocked?.code, undefined);
      assert.deepEqual(f.delays, [100]);
    }
    if (scenario === "launchd") assert.deepEqual(f.delays, [100, 100, 100]);
    if (scenario === "persistent root") assert.deepEqual(f.delays, [100, 100, 100, 100]);
    if (snapshot) {
      assert.deepEqual(blocked?.blockers, [
        { pid: f.pid + 1, parent: process.pid, uid: process.getuid(), name: "AReaL Harness GUI" },
      ]);
    }
    if (scenario === "cli") {
      const [state, blockers] = onState.mock.calls.at(-1).arguments;
      assert.equal(state.diagnosticCode, "LIFECYCLE_BLOCKED");
      assert.equal("blockers" in state, false);
      assert.deepEqual(blockers, [{ pid: f.pid, name: "areal", parent: 1, uid: process.getuid() }]);
    }
    assert.equal(result.status, allowed ? "installing" : "error");
    if (!allowed) assert.equal(blocked?.code, "LIFECYCLE_BLOCKED");
    assert.equal(native.mock.callCount(), scenario === "early" ? 0 : 1);
    assert.equal(updater.quitAndInstall.mock.callCount(), allowed ? 1 : 0);
    if (scenario === "own") await assert.rejects(recheck(), { code: "LIFECYCLE_BLOCKED" });
  });
}

for (const scenario of ["main", "service", "alias", "system uid", "macos system"])
  test(
    "only the current " + scenario + " reporter is released from the package gate",
    async (t) => {
      const f = await fixture(t, scenario);
      await f.run();
    },
  );

for (const scenario of [
  "foreign",
  "crossed",
  "cli",
  "duplicate",
  "quoted",
  "missing",
  "uid",
  "changed",
])
  test("package gate retains " + scenario + " ownership blockers", async (t) => {
    const f = await fixture(t, scenario);
    await assert.rejects(
      f.run(),
      (error) =>
        error.code === "LIFECYCLE_BLOCKED" &&
        error.message.includes(String(f.pid)) &&
        (scenario !== "cli" || error.blockers?.some((p) => p.pid === f.pid && p.name === "areal")),
    );
  });

test("unparsed process enumeration keeps the package gate closed", async (t) => {
  const f = await fixture(t, "unparsed");
  await assert.rejects(f.run(), (error) => error.code === "LIFECYCLE_BLOCKED");
});

for (const scenario of [
  "child host",
  "child relay",
  "unknown",
  "deleted alias",
  "only dyld",
  "kernel child",
]) {
  test("package admission rejects " + scenario, async (t) => {
    const f = await fixture(t, scenario);
    await assert.rejects(f.run(), { code: "LIFECYCLE_BLOCKED" });
  });
}
test("verified external Host must match the running executable and PID", async (t) => {
  const f = await fixture(t, "outside");
  const runtime = { pid: f.pid, executable: f.external, generation: "original" };
  await f.run(runtime);
  await assert.rejects(f.run({ ...runtime, pid: f.pid + 1 }), { code: "LIFECYCLE_BLOCKED" });
  await assert.rejects(f.run({ ...runtime, executable: f.external + "-other" }), {
    code: "LIFECYCLE_BLOCKED",
  });
});

test("repair checks both sides of native preparation without executing the broken binary", async (t) => {
  const f = await fixture(t, "late holder");
  const recheck = await f.release();
  await assert.rejects(recheck(), { code: "LIFECYCLE_BLOCKED" });
  assert.deepEqual(f.lookups, ["/usr/bin/osascript", "/usr/bin/osascript"]);
});
test("offline lookup falls back when bundled executable is missing", async (t) => {
  const f = await fixture(t, "broken binary");
  const recheck = await f.release(false);
  await recheck();
  assert.equal(f.lookups.filter((file) => file === "/usr/bin/osascript").length, 2);
});
for (const scenario of ["repair child", "no lookup", "foreign", "child host"])
  test("repair keeps package blocker " + scenario, async (t) => {
    const f = await fixture(t, scenario);
    await assert.rejects(f.release(), { code: "LIFECYCLE_BLOCKED" });
  });

test(
  "repair uses the macOS kernel path of the running process",
  { skip: process.platform !== "darwin" },
  async () => {
    const { kernelPaths } = require("../app/src/update/package-users.cjs");
    const paths = await kernelPaths("", [process.pid], true);
    assert.equal(await realpath(paths[process.pid]), await realpath(process.execPath));
  },
);

for (const field of [
  "connecting",
  "initializing",
  "archiving",
  "hostStopInFlight",
  "restarting",
  "lifecyclePending",
]) {
  test("offline package scan rejects concurrent " + field, async (t) => {
    const f = await fixture(t);
    const backend = { desktopOwner: {} };
    const scan = f.release(true, backend);
    backend[field] = true;
    await assert.rejects(scan, { code: "LIFECYCLE_BLOCKED" });
  });
}

test("native takeover keeps the old bundle fenced even if the updater exits", async (t) => {
  const fs = require("node:fs");
  const {
    acquireInstallFence,
    admitPackageLaunch,
    installMarker,
  } = require("../app/src/update/package-users.cjs");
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
    } = require("../app/src/update/package-users.cjs");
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
