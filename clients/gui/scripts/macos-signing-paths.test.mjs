import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createRequire } from "node:module";
import { execFileSync, spawnSync } from "node:child_process";
import {
  preserveSignedPaths,
  signLocalMacOSApp,
  createSigningFilter,
} from "./macos-signing-paths.mjs";

test("outer signing preserves Core bytes through main and background-service resource paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "areal-sign-paths-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contents = join(root, "Candidate.app/Contents");
  const shared = join(contents, "Resources");
  const service = join(contents, "Frameworks/Service.app/Contents");
  await mkdir(shared, { recursive: true });
  await mkdir(service, { recursive: true });
  await symlink("../../../Resources", join(service, "Resources"));
  const names = [
    "areal-core/bin/areal",
    "areal-core/libexec/areal/areal-runtime",
    "areal-core/libexec/areal/areal-runtime-fs",
  ];
  const paths = [];
  for (const name of names) {
    const path = join(shared, name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "signed Core: " + name);
    paths.push(path);
  }
  const others = [
    join(contents, "MacOS/GUI"),
    join(service, "MacOS/Service"),
    join(contents, "Frameworks/Native.framework/Versions/A/Native"),
  ];
  for (const other of others) {
    await mkdir(join(other, ".."), { recursive: true });
    await writeFile(other, "unsigned nested executable");
  }
  const ignore = preserveSignedPaths(paths);
  for (const path of [
    ...paths,
    ...names.map((name) => join(service, "Resources", name)),
    ...others,
  ]) {
    if (!ignore(path)) await writeFile(path, "outer signature");
  }
  for (let i = 0; i < paths.length; i++)
    assert.equal(await readFile(paths[i], "utf8"), "signed Core: " + names[i]);
  for (const other of others) assert.equal(await readFile(other, "utf8"), "outer signature");
  assert.equal(ignore(join(contents, "Resources/areal-core/LICENSE")), false);
});

test("missing protected input fails closed rather than silently ignoring another path", () => {
  assert.throws(() => preserveSignedPaths([join(tmpdir(), "absent-areal-signing-core", "areal")]));
});

test("local signing covers nested libraries before enclosing bundles without following resource aliases", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "areal-local-signing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Candidate.app");
  const frameworks = join(app, "Contents/Frameworks");
  const libraries = [
    "Electron.framework/Versions/A/Libraries/libmedia.dylib",
    "Service.app/Contents/Frameworks/Native.framework/addon.node",
  ];
  for (const name of libraries) {
    await mkdir(join(frameworks, name, ".."), { recursive: true });
    await writeFile(join(frameworks, name), "native fixture");
  }
  const resources = join(app, "Contents/Resources");
  await mkdir(resources);
  const addon = join(
    resources,
    "app.asar.unpacked/node_modules/@crowecawcaw/xa11y-darwin-arm64/xa11y.darwin-arm64.node",
  );
  await mkdir(join(addon, ".."), { recursive: true });
  await writeFile(addon, "native fixture");
  await writeFile(join(resources, "core.dylib"), "protected Core bytes");
  await symlink("../../../Resources", join(frameworks, "Service.app/Contents/Resources"));
  await symlink("../../Resources", join(frameworks, "ResourceAlias"));
  const calls = [];
  await signLocalMacOSApp(app, (command, args) => calls.push({ command, args }));
  assert.equal(calls.length, 8);
  assert.deepEqual(
    calls.filter((call) => call.args[0] === "--force").map((call) => call.args.at(-1)),
    [...libraries.map((name) => join(frameworks, name)), addon, app],
  );
  assert.equal(
    calls.some((call) => call.args.at(-1).includes("ResourceAlias")),
    false,
  );
  assert.equal(await readFile(join(resources, "core.dylib"), "utf8"), "protected Core bytes");
  assert.deepEqual(calls.at(-1).args, ["--verify", "--deep", "--strict", app]);
});

test("a failed nested signature prevents sealing an incomplete local app", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "areal-failed-signing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Candidate.app");
  await mkdir(join(app, "Contents/Frameworks"), { recursive: true });
  await writeFile(join(app, "Contents/Frameworks/library.dylib"), "fixture");
  const calls = [];
  await assert.rejects(
    signLocalMacOSApp(app, (_command, args) => {
      calls.push(args);
      throw new Error("nested signing failed");
    }),
    /nested signing failed/,
  );
  assert.equal(calls.length, 1);
  assert.equal(
    calls.some((args) => args.at(-1) === app),
    false,
  );
});

test("Developer ID Core signing retains credential identities across build bytes and locations", async (t) => {
  const { signCoreTools } = await import("./macos-signing-paths.mjs");
  const { createHash } = await import("node:crypto");
  const root = await mkdtemp(join(tmpdir(), "areal-core-signing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const build of ["previous", "successor"]) {
    const directory = join(root, build);
    const files = {};
    for (const name of [
      "bin/areal",
      "libexec/areal/areal-runtime",
      "libexec/areal/areal-runtime-fs",
    ]) {
      await mkdir(join(directory, name, ".."), { recursive: true });
      await writeFile(join(directory, name), build);
      files[name] = createHash("sha256").update(build).digest("hex");
    }
    const calls = [];
    const manifest = { files };
    await signCoreTools({
      directory,
      manifest,
      identity: "test-identity",
      run: (_command, args) => calls.push(args),
    });
    const signs = calls.filter((args) => args.includes("--sign"));
    assert.deepEqual(
      signs.map((args) => args[args.indexOf("--identifier") + 1]),
      ["org.areal.harness.core", "org.areal.harness.runtime", "org.areal.harness.runtime-fs"],
    );
    assert.ok(signs.every((args) => args.includes("--timestamp") && args.includes("runtime")));

    // 本地不公证档支持跳过在线时间戳请求，保持标识符与 Hardened Runtime 不变。
    const localCalls = [];
    const localManifest = { files: { ...files } };
    await signCoreTools({
      directory,
      manifest: localManifest,
      identity: "test-identity",
      timestamp: false,
      run: (_command, args) => localCalls.push(args),
    });
    const localSigns = localCalls.filter((args) => args.includes("--sign"));
    assert.ok(
      localSigns.every(
        (args) =>
          args.includes("--timestamp=none") &&
          !args.includes("--timestamp") &&
          args.includes("runtime"),
      ),
    );
  }
});

test("local default needs no credentials while notarized requires them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "areal-package-default-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const name of [
    "CSC_NAME",
    "APPLE_KEYCHAIN_PROFILE",
    "AREAL_GUI_UNSIGNED_LOCAL",
    "AREAL_GUI_RELEASE",
  ])
    delete env[name];
  const script = new URL("./package.mjs", import.meta.url).pathname;
  const local = spawnSync(process.execPath, [script, "--output", root], {
    env,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.notEqual(local.status, 0);
  assert.match(
    local.stderr,
    process.platform === "darwin" && process.arch === "arm64"
      ? /Package output already exists/
      : /macOS arm64/,
  );
  const formal = spawnSync(process.execPath, [script, "--signing", "notarized"], {
    env,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.notEqual(formal.status, 0);
  assert.match(formal.stderr, /Developer ID requires --identity/);
});

test("distribution signing selects native code once and leaves data to the resource seal", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "areal-sign-filter-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Candidate.app");
  const framework = join(app, "Contents/Frameworks/Native.framework");
  await mkdir(join(framework, "Versions/A"), { recursive: true });
  const native = join(framework, "Versions/A/Native");
  await writeFile(native, Buffer.from("cffaedfe00000000", "hex"));
  await symlink("A", join(framework, "Versions/Current"));
  await symlink("Versions/Current/Native", join(framework, "Native"));
  const resources = join(app, "Contents/Resources");
  await mkdir(resources);
  const data = join(resources, "locale.pak");
  await writeFile(data, Buffer.from([0, 1, 2, 3, 4]));
  const core = join(resources, "core");
  await writeFile(core, Buffer.from("cafebabe00000000", "hex"));
  const ignore = createSigningFilter({ app, protectedPaths: [core] });
  assert.equal(ignore(data), true);
  assert.equal(ignore(native), false);
  assert.equal(ignore(join(framework, "Native")), true);
  assert.equal(ignore(join(framework, "Versions/Current/Native")), true);
  assert.equal(ignore(core), true);
  assert.equal(ignore(framework), false);
  assert.equal(ignore(app), false);
  assert.throws(() => ignore(join(resources, "missing")));
});

test(
  "filtered signing still seals resources and rejects later resource edits",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "areal-sign-seal-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const app = join(root, "Fixture.app");
    await mkdir(join(app, "Contents/MacOS"), { recursive: true });
    await mkdir(join(app, "Contents/Resources"));
    await copyFile("/usr/bin/true", join(app, "Contents/MacOS/fixture"));
    await writeFile(
      join(app, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.areal.signing.fixture</string><key>CFBundleExecutable</key><string>fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
    );
    const resource = join(app, "Contents/Resources/locale.pak");
    await writeFile(resource, Buffer.from([0, 1, 2, 3, 4]));
    const require = createRequire(new URL("../app/package.json", import.meta.url));
    const builderRequire = createRequire(require.resolve("electron-builder"));
    const { signAsync } = builderRequire("@electron/osx-sign");
    const targets = [];
    await signAsync({
      app,
      platform: "darwin",
      identity: "-",
      identityValidation: false,
      gatekeeperAssess: false,
      preAutoEntitlements: false,
      preEmbedProvisioningProfile: false,
      ignore: createSigningFilter({ app, protectedPaths: [] }),
      optionsForFile: (path) => {
        targets.push(path);
        return {
          hardenedRuntime: true,
          entitlements: new URL("./entitlements.mac.plist", import.meta.url).pathname,
        };
      },
    });
    assert.ok(targets.includes(app));
    assert.ok(targets.includes(join(app, "Contents/MacOS/fixture")));
    assert.ok(!targets.includes(resource));
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
    await writeFile(resource, "changed resource");
    assert.throws(() =>
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "pipe" }),
    );
  },
);

test(
  "notarization timing preserves failed runs across resume without contacting Apple",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "areal-sign-timing-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { realpath } = await import("node:fs/promises");
    const output = await realpath(root);
    await writeFile(
      join(output, "notarization.json"),
      JSON.stringify({
        schema: 1,
        output,
        phase: "signed",
        appName: "Missing.app",
        historyPreflight: { passed: true },
      }),
    );
    for (let i = 0; i < 2; i++) {
      const result = spawnSync(
        process.execPath,
        [new URL("./notarize-macos.mjs", import.meta.url).pathname, "--resume", "--output", output],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 1, result.stderr);
    }
    const events = (await readFile(join(output, "notarization-timings.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(new Set(events.map((event) => event.runId)).size, 2);
    assert.deepEqual(
      events.map((event) => event.status),
      ["running", "failed", "running", "failed"],
    );
    const commands = (await readFile(join(output, "commands.log"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(commands.length, 2);
    for (const record of commands) {
      assert.equal(record.command[0], "/usr/bin/codesign");
      assert.equal(record.command[1], "--verify");
      assert.ok(record.durationMs >= 0);
      assert.notEqual(record.exitCode, 0);
    }
  },
);

test(
  "local signing and skipped formal acceptance keep distinct Apple boundaries",
  { skip: process.platform !== "darwin" || process.arch !== "arm64" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "areal-sign-modes-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const app = join(root, "Fixture.app");
    await mkdir(join(app, "Contents/Frameworks/Electron Framework.framework"), { recursive: true });
    await mkdir(join(app, "Contents/Resources/areal-core"), { recursive: true });
    await writeFile(
      join(app, "Contents/Resources/areal-core/manifest.json"),
      JSON.stringify({ apiVersion: "areal.core.v1", platform: "darwin/arm64", files: {} }),
    );
    await writeFile(
      join(app, "Contents/Resources/desktop-build.json"),
      JSON.stringify({ browserRuntimeMode: "external" }),
    );
    const preload = join(root, "native-boundaries.cjs");
    await writeFile(
      preload,
      `
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const Module = require('node:module');
const original = Module._load;
Module._load = function(name, ...args) {
  if (name === '@electron/osx-sign') return { signAsync: async () => {} };
  if (name.endsWith('/packages/workbench/node/bundle.cjs')) return { verifyCoreBundle: () => ({}) };
  return original.call(this, name, ...args);
};
function call(bin, args) {
  fs.appendFileSync(process.env.MODE_CALLS, JSON.stringify([bin, ...args]) + '\\n');
  if (bin === process.execPath) throw new Error('Unexpected functional test');
  if (bin.endsWith('/xcrun')) {
    if (process.env.LOCAL_MODE === '1') throw new Error('Local signing contacted Apple');
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    if (args[1] === 'submit') {
      const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(args[2])).digest('hex');
      global.receiptDigest = digest;
      return { stdout: JSON.stringify({id}) };
    }
    if (args[1] === 'wait') return {stdout: JSON.stringify({status: 'Accepted'})};
    if (args[1] === 'log') fs.writeFileSync(args.at(-1), JSON.stringify({jobId: id, sha256: global.receiptDigest, status: 'Accepted'}));
    if (args[0] === 'stapler' && args[1] === 'staple' && process.env.RESUME_STAPLED === '1')
      return { status: 73, stdout: '', stderr: 'Error 73 EX_CANTCREAT' };
    return {stdout: '{}'};
  }
  if (bin.endsWith('/plutil')) return { stdout: JSON.stringify({ CFBundleIdentifier: process.env.RUNTIME_MODE ? 'org.areal.harness.browser' : 'org.areal.harness.gui', CFBundleShortVersionString: '1.0.0' }) };
  if (bin.endsWith('/security')) return { stdout: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Fixture (AAAAAAAAAA)"' };
  if (bin.endsWith('/ditto')) {
    if (args[0] === '-c') fs.writeFileSync(args.at(-1), 'archive');
    else fs.cpSync(args[0], args[1], { recursive: true });
  }
  return { stdout: '', stderr: 'TeamIdentifier=AAAAAAAAAA\\nflags=0x10000(runtime)\\nCDHash=fixture' };
}
cp.execFileSync = (bin, args) => call(bin, args).stdout;
cp.spawnSync = (bin, args, options) => {
  const result = { status: 0, ...call(bin, args) };
  if (typeof options?.stdio?.[1] === 'number') fs.writeSync(options.stdio[1], result.stdout || '');
  return result;
};
Module.syncBuiltinESMExports();
Module.registerHooks({ load(url, context, next) {
  if (process.env.RUNTIME_MODE && url.endsWith('/browser-runtime.mts')) return {format:'module',shortCircuit:true,source:\`
    import {writeFileSync} from "node:fs";
    export const runtimeName="AReaL Browser Runtime.app",runtimeRoot="Contents/Resources/areal-browser",runtimeArchive="runtime.dmg",descriptorName="runtime.json";
    export const signBrowserTools=async()=>[],runtimeInventory=async()=>[],verifyBrowserPins=async()=>{};
    export function exportRuntimeDescriptor(output){writeFileSync(output+"/runtime.json","descriptor");return {verified:true};}
  \`};
  if (url.endsWith('/macos-signing-paths.mjs')) return { format: 'module', shortCircuit: true, source: 'export const signNativeBrowser = async () => []; export const signCoreTools = async () => []; export const createSigningFilter = () => () => false;' };
  if (url.endsWith('/macos-dmg.mjs')) return { format: 'module', shortCircuit: true, source: 'import {writeFileSync} from "node:fs"; export async function buildMacOSDmg({destination}) {writeFileSync(destination, "dmg");return {};}' };
  return next(url, context);
}});
`,
    );
    const helper = join(root, "AReaL Browser Runtime.app");
    await mkdir(join(helper, "Contents/Resources/areal-browser"), { recursive: true });
    const { createHash } = await import("node:crypto");
    const runtimeDir = join(root, "formal-runtime");
    await mkdir(runtimeDir, { recursive: true });
    const formalDmg = "formal-runtime-dmg";
    const formalArchiveHash = createHash("sha256").update(formalDmg).digest("hex");
    const formalDescRaw = JSON.stringify({
      schemaVersion: 1,
      archive: { sha256: formalArchiveHash },
    });
    const formalDescHash = createHash("sha256").update(formalDescRaw).digest("hex");
    await writeFile(join(runtimeDir, "areal-browser-runtime-v1.json"), formalDescRaw);
    await writeFile(join(runtimeDir, "AReaL-Browser-Runtime-macos-arm64.dmg"), formalDmg);
    const cleanRuntimeEnv = { ...process.env };
    for (const k of ["DIR", "PIN", "MIRROR", "DESCRIPTOR_URL", "ARCHIVE_URL"]) {
      delete cleanRuntimeEnv[`AREAL_BROWSER_RUNTIME_${k}`];
    }
    for (const mode of ["local-app", "local", "formal", "runtime"]) {
      const runtime = mode === "runtime";
      const local = mode !== "formal" && !runtime;
      const appOnly = mode === "local-app";
      if (mode === "formal") {
        // 正式 notarized external 必须拒绝缺失 browserRuntime 契约的 desktop-build.json。
        const badFormalOut = join(root, "formal-missing-contract");
        const badFormal = spawnSync(
          process.execPath,
          [
            "--require",
            preload,
            new URL("./notarize-macos.mjs", import.meta.url).pathname,
            "--app",
            app,
            "--output",
            badFormalOut,
            "--identity",
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "--skip-tests",
            "--keychain-profile",
            "fixture",
          ],
          {
            encoding: "utf8",
            env: {
              ...cleanRuntimeEnv,
              RUNTIME_MODE: "",
              MODE_CALLS: join(root, "formal-missing-calls"),
              LOCAL_MODE: "0",
            },
          },
        );
        assert.notEqual(badFormal.status, 0);
        assert.match(badFormal.stderr, /browserRuntime contract/i);
        await writeFile(
          join(app, "Contents/Resources/desktop-build.json"),
          JSON.stringify({
            browserRuntimeMode: "external",
            browserRuntime: {
              descriptorSha256: formalDescHash,
              archive: { sha256: formalArchiveHash },
            },
          }),
        );
      }
      const output = join(root, mode);
      const calls = join(root, `${mode}-calls`);
      const result = spawnSync(
        process.execPath,
        [
          "--require",
          preload,
          new URL("./notarize-macos.mjs", import.meta.url).pathname,
          "--app",
          runtime ? helper : app,
          ...(runtime ? ["--runtime"] : []),
          "--output",
          output,
          "--identity",
          "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          ...(appOnly
            ? ["--no-notarize", "--app-only"]
            : local
              ? ["--no-notarize"]
              : ["--skip-tests", "--keychain-profile", "fixture"]),
        ],
        {
          encoding: "utf8",
          env: {
            ...cleanRuntimeEnv,
            ...(mode === "formal" ? { AREAL_BROWSER_RUNTIME_DIR: runtimeDir } : {}),
            RUNTIME_MODE: runtime ? "1" : "",
            MODE_CALLS: calls,
            LOCAL_MODE: local ? "1" : "0",
          },
        },
      );
      const commands = (await readFile(calls, "utf8")).trim().split("\n").map(JSON.parse);
      assert.ok(!commands.some(([bin]) => bin === process.execPath));
      if (appOnly) {
        assert.equal(result.status, 0, result.stderr);
        const state = JSON.parse(await readFile(join(output, "notarization.json"), "utf8"));
        assert.equal(state.phase, "complete");
        assert.equal(state.appOnly, true);
        assert.deepEqual(state.artifacts, {});
        assert.ok(commands.some(([bin, flag]) => bin.endsWith("/codesign") && flag === "--verify"));
        assert.ok(!commands.some(([bin]) => bin.endsWith("/hdiutil")));
        assert.ok(!commands.some(([bin]) => bin.endsWith("/xcrun") || bin.endsWith("/spctl")));
      } else if (local) {
        assert.equal(result.status, 0, result.stderr);
        const state = JSON.parse(await readFile(join(output, "notarization.json"), "utf8"));
        assert.equal(state.phase, "complete");
        assert.deepEqual(state.notarization, {});
        assert.equal(state.packagedGui, "skipped-by-request");
        assert.ok(commands.some(([bin, flag]) => bin.endsWith("/codesign") && flag === "--verify"));
        assert.ok(
          commands.some(([bin, action]) => bin.endsWith("/hdiutil") && action === "attach"),
        );
        assert.ok(!commands.some(([bin]) => bin.endsWith("/xcrun") || bin.endsWith("/spctl")));
      } else {
        assert.equal(result.status, 0, result.stderr);
        const state = JSON.parse(await readFile(join(output, "notarization.json"), "utf8"));
        assert.equal(state.phase, "complete");
        assert.equal(state.skipTests, true);
        assert.equal(state.packagedModelSelection, "skipped-by-request");
        assert.equal(state.notarization.zip.status, "Accepted");
        assert.equal(state.notarization.dmg.status, "Accepted");
        if (runtime) {
          assert.deepEqual(Object.keys(state.artifacts), ["runtime.dmg", "runtime.json"]);
          assert.equal(state.browserRuntime.verified, true);
          assert.deepEqual(
            commands
              .filter(([bin, command]) => bin.endsWith("/xcrun") && command === "notarytool")
              .filter((command) => command[2] === "submit")
              .map((command) => command[3].split("/").at(-1)),
            ["app-submission.zip", "runtime.dmg"],
          );
          // 模拟在临时 ZIP 已移除、描述符尚未完成时恢复。禁止重传或接受错配的回执。
          const resume = () =>
            spawnSync(
              process.execPath,
              [
                "--require",
                preload,
                new URL("./notarize-macos.mjs", import.meta.url).pathname,
                "--resume",
                "--output",
                output,
              ],
              {
                encoding: "utf8",
                env: { ...process.env, RUNTIME_MODE: "1", RESUME_STAPLED: "1", MODE_CALLS: calls },
              },
            );
          const statePath = join(output, "notarization.json");
          state.phase = "finalizing";
          const digest = state.notarization.zip.sha256;
          state.notarization.zip.sha256 = "0".repeat(64);
          await writeFile(statePath, JSON.stringify(state));
          assert.match(resume().stderr, /Apple log archive digest mismatch/);
          state.notarization.zip.sha256 = digest;
          await writeFile(statePath, JSON.stringify(state));
          const recovered = resume();
          assert.equal(recovered.status, 0, recovered.stderr);
          assert.match(recovered.stderr, /already stapled, skipping re-staple/);
          assert.equal(JSON.parse(await readFile(statePath, "utf8")).phase, "complete");
          const all = (await readFile(calls, "utf8")).trim().split("\n").map(JSON.parse);
          assert.equal(all.filter((args) => args[2] === "submit").length, 2);
          assert.ok(!all.some((args) => args[1] === "stapler" && args[2] === "staple"));
        }
        assert.ok(commands.some(([bin, action]) => bin.endsWith("/xcrun") && action === "stapler"));
        assert.ok(commands.some(([bin]) => bin.endsWith("/spctl")));
      }
    }
  },
);

test("replacement preflight compares the installed GUI and requested refs across cherry-picks", async (t) => {
  const { checkPackageSources } = await import("./package-build.mjs");
  const root = await mkdtemp(join(tmpdir(), "areal-package-sources-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("config", "user.name", "Package fixture");
  git("config", "user.email", "fixture@example.org");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", "/dev/null");
  const commit = async (name) => {
    await writeFile(join(root, name), name);
    git("add", name);
    git("commit", "--quiet", "-m", name);
    return git("rev-parse", "HEAD");
  };
  const base = await commit("base");
  const installed = await commit("installed");
  const feature = await commit("feature");
  git("checkout", "--quiet", "-b", "candidate", base);
  const first = await commit("independent");
  const resourceDir = join(root, "installed.app/Contents/Resources");
  await mkdir(join(resourceDir, "areal-core"), { recursive: true });
  await writeFile(
    join(resourceDir, "areal-core/manifest.json"),
    JSON.stringify({ sourceRevision: first }),
  );
  const metadata = join(resourceDir, "desktop-build.json");
  const identity = "a".repeat(64);
  const source = { revision: installed, dirty: false };
  await writeFile(metadata, JSON.stringify({ identity, source }));
  const options = { root, installedApp: join(root, "installed.app"), requiredRefs: [feature] };
  await assert.rejects(
    checkPackageSources({ ...options, candidate: first }),
    (error) => error.message.includes(installed) && error.message.includes(feature),
  );
  git("cherry-pick", installed, feature);
  const final = git("rev-parse", "HEAD");
  assert.notEqual(final, feature);
  assert.deepEqual(await checkPackageSources({ ...options, candidate: final }), [
    installed,
    feature,
  ]);
  assert.deepEqual(await checkPackageSources({ root, candidate: final, requiredRefs: [base] }), [
    base,
  ]);
  await writeFile(metadata, JSON.stringify({ identity }));
  await assert.rejects(checkPackageSources({ ...options, candidate: final }), /installed-evidence/);
  const evidence = join(root, "package-evidence.json");
  const original = join(root, "original.app");
  const originalResources = join(original, "Contents/Resources");
  await mkdir(originalResources, { recursive: true });
  await writeFile(evidence, JSON.stringify({ app: original, source }));
  await writeFile(
    join(originalResources, "desktop-build.json"),
    JSON.stringify({ identity: "b".repeat(64) }),
  );
  const previous = { ...options, candidate: final, installedEvidence: evidence };
  await assert.rejects(checkPackageSources(previous), /identity/);
  await writeFile(join(originalResources, "desktop-build.json"), JSON.stringify({ identity }));
  assert.deepEqual(await checkPackageSources(previous), [installed, feature]);
});

test("slim distribution fails closed without signed media and forbids a bundled release", async (t) => {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    return t.skip("macOS arm64 packaging");
  const root = await mkdtemp(join(tmpdir(), "areal-slim-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, AREAL_GUI_RELEASE: "1" };
  delete env.AREAL_BROWSER_RUNTIME_DIR;
  delete env.AREAL_BROWSER_PUBLIC_KEY_FILE;
  const script = new URL("./package.mjs", import.meta.url).pathname;
  for (const bundled of [true, false]) {
    const result = spawnSync(
      process.execPath,
      [
        script,
        "--formats",
        "app",
        "--core-profile",
        "release",
        "--output",
        join(root, "output"),
        ...(bundled ? ["--bundle-browser"] : []),
      ],
      { env, encoding: "utf8", timeout: 15000 },
    );
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      bundled
        ? /Bundled browser is for local app testing only/
        : /Slim distribution requires signed browser runtime/,
    );
  }
});

test("idempotent stapler and startup preflight enforce fast-fail invariants", async (t) => {
  const { stapleIfNeeded: st, runStartupPreflight: pf } = await import("./notarize-macos.mjs");
  const { createHash } = await import("node:crypto");
  const mk = (l, fn) => (b, a) => ({ status: fn(l.push([b, ...a])) });
  for (const tgt of ["/tmp/Fixture.app", "/tmp/Fixture.dmg"]) {
    const [skip, logs, calls, sigs] = [[], [], [], []];
    const r1 = st(
      tgt,
      mk(skip, () => 0),
      (m) => logs.push(m),
    );
    assert.deepEqual(r1, { stapled: false, skipped: true });
    assert.deepEqual(skip, [["/usr/bin/xcrun", "stapler", "validate", tgt]]);
    assert.ok(logs.some((l) => l.includes("already stapled, skipping re-staple")));
    assert.deepEqual(
      st(
        tgt,
        mk(calls, (n) => (n === 1 ? 65 : 0)),
        () => {},
      ),
      { stapled: true, skipped: false },
    );
    assert.deepEqual(
      calls.map((c) => c[2]),
      ["validate", "staple", "validate"],
    );
    const onSig = (_, a) => (sigs.push(a[1]), { status: null, signal: "SIGTERM" });
    assert.throws(() => st(tgt, onSig), /signal/i);
    assert.deepEqual(sigs, ["validate"]);
    assert.throws(() => st(tgt, () => ({ status: null, error: new Error("spawn") })), /spawn/);
  }
  const root = await mkdtemp(join(tmpdir(), "areal-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "A".repeat(40);
  const okExec = (b) =>
    b.endsWith("/security") ? `${id} "Developer ID Application: X (AAAAAAAAAA)"` : "{}";
  const base = { signing: "developer-id", identity: id, listProcesses: () => [], exec: okExec };
  const badP = () => [{ pid: 99991, comm: "/tmp/gone/bin/areal" }];
  const rej = assert.rejects;
  await rej(
    pf({ ...base, env: {}, listProcesses: badP, pathExists: () => false }),
    /99991.*parentExists=false.*kill 99991/,
  );
  await rej(pf({ ...base, env: {}, exec: () => "" }), /keychain/);
  await rej(
    pf({ ...base, env: {}, desktopBuildPath: join(root, "no.json") }),
    /desktop-build\.json/,
  );
  await pf({ ...base, env: {}, desktopBuild: { browserRuntimeMode: "bundled" } });
  await pf({ ...base, env: {}, desktopBuild: { browserRuntimeMode: "external" } });
  await pf({
    ...base,
    signing: "notarized",
    profile: "p",
    env: {},
    desktopBuild: { browserRuntimeMode: "bundled" },
  });
  const corruptDir = await mkdtemp(join(tmpdir(), "areal-preflight-corrupt-"));
  t.after(() => rm(corruptDir, { recursive: true, force: true }));
  const [dN, aN, dmg] = [
    "areal-browser-runtime-v1.json",
    "AReaL-Browser-Runtime-macos-arm64.dmg",
    "fake-dmg",
  ];
  await writeFile(join(corruptDir, dN), "{}");
  await writeFile(join(corruptDir, aN), "corrupt-dmg");
  // P1-4: notarized external 模式严禁跳过缺失/空 browserRuntime 契约或损坏 DMG 校验。
  await rej(
    pf({
      ...base,
      signing: "notarized",
      profile: "p",
      env: {},
      desktopBuild: { browserRuntimeMode: "external" },
    }),
    /browserRuntime contract/i,
  );
  await rej(
    pf({
      ...base,
      signing: "notarized",
      profile: "p",
      env: { AREAL_BROWSER_RUNTIME_DIR: corruptDir },
      desktopBuild: { browserRuntimeMode: "external", browserRuntime: {} },
    }),
    /browserRuntime contract/i,
  );
  await rej(
    pf({
      ...base,
      signing: "notarized",
      profile: "p",
      env: { AREAL_BROWSER_RUNTIME_DIR: corruptDir },
      desktopBuild: {
        browserRuntimeMode: "external",
        browserRuntime: { descriptorSha256: "0".repeat(64), archive: { sha256: "0".repeat(64) } },
      },
    }),
    /browserRuntime contract/i,
  );
  const aH = createHash("sha256").update(dmg).digest("hex");
  const dRaw = JSON.stringify({ schemaVersion: 1, archive: { sha256: aH } });
  const dH = createHash("sha256").update(dRaw).digest("hex");
  const pfx = `MCowBQYDK2VwAyEA${"A".repeat(43)}=:`;
  const db = {
    browserRuntimeMode: "external",
    browserRuntime: { descriptorSha256: dH, archive: { sha256: aH } },
  };
  await rej(
    pf({
      ...base,
      signing: "notarized",
      profile: "p",
      env: { AREAL_BROWSER_RUNTIME_PIN: pfx + dH },
      desktopBuild: { browserRuntimeMode: "external" },
    }),
    /browserRuntime contract/i,
  );
  await rej(
    pf({ ...base, signing: "notarized", profile: "p", env: {}, desktopBuild: db }),
    /AREAL_BROWSER_RUNTIME_DIR/,
  );
  const P = "AREAL_BROWSER_RUNTIME_";
  const env = {
    [P + "DIR"]: root,
    [P + "PIN"]: pfx + dH,
    [P + "DESCRIPTOR_URL"]: "https://e.org/d",
    [P + "ARCHIVE_URL"]: "https://e.org/a",
  };
  const go = (x = {}) =>
    pf({ ...base, env, desktopBuild: db, checkUrl: async () => ({ status: 200 }), ...x });
  await rej(go(), /descriptor/i);
  await writeFile(join(root, dN), dRaw);
  await rej(go(), /archive|dmg/i);
  await writeFile(join(root, aN), "corrupt");
  await rej(go(), /mismatch/i);
  await writeFile(join(root, aN), dmg);
  await writeFile(join(root, "SHA256SUMS.txt"), `${dH}  ${dN}\n`);
  await rej(go(), /SHA256SUMS/);
  await writeFile(join(root, "SHA256SUMS.txt"), `${dH}  ${dN}\n${aH}  ${aN}\n`);
  await rej(go({ env: { ...env, [P + "PIN"]: pfx + "b".repeat(64) } }), /mismatch/i);
  await rej(go({ checkUrl: async () => ({ status: 404 }) }), /HEAD 200/);
  assert.equal((await go({ signing: "notarized", profile: "p" })).teamId, "AAAAAAAAAA");
});
