import {
  cachedBuild,
  checkPackageSources,
  ensureRelayDependencies,
  guiBuildInput,
  treeHash,
  withStaging,
  createTimings,
} from "./package-build.mjs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join, resolve, relative } from "node:path";
import { cp, chmod, realpath, lstat, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stageCoreApp } from "./stage-app.mjs";
import { buildMacOSDmg } from "./macos-dmg.mjs";
import { parseArgs } from "node:util";
import { buildRelayResources } from "./relay-resources.mts";
import { signLocalMacOSApp } from "./macos-signing-paths.mjs";
import { checkIcon } from "./macos-icon.mjs";
const gui = fileURLToPath(new URL("..", import.meta.url));
const root = resolve(gui, "../..");
const require = createRequire(join(gui, "app/package.json"));
async function stageBrowser(resources) {
  const automation = join(gui, "packages/browser-automation");
  const library = await realpath(join(automation, "node_modules/playwright-core"));
  const { registry } = require(join(library, "lib/server/registry/index.js"));
  const chrome = await realpath(registry.findExecutable("chromium").executablePath());
  const app = resolve(chrome, "../../..");
  assert(app.endsWith(".app"));
  const destination = join(resources, "areal-browser");
  const runtime = "areal-browser-worker";
  const profile = coreProfile === "debug" ? "dev" : coreProfile;
  const deploy = execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "--profile",
      profile,
      "-p",
      "areal-runtime-exec-native",
      "--bin",
      runtime,
      "--message-format=json",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const artifact = deploy
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((item) => item.target?.name === runtime && item.executable);
  assert(artifact);
  await mkdir(join(destination, "dist"), { recursive: true });
  await cp(artifact.executable, join(destination, runtime));
  await cp(await realpath(process.execPath), join(destination, "node"));
  await cp(join(automation, "package.json"), join(destination, "package.json"));
  await cp(library, join(destination, "playwright-core"), {
    recursive: true,
    verbatimSymlinks: true,
  });
  for (const file of ["modeBWorker.cjs", "modeBProvider.cjs"]) {
    await cp(join(automation, "dist", file), join(destination, "dist", file));
  }
  // 保留 Chromium 内嵌的框架链接和原签名，避免展开多个相同的版本目录。
  execFileSync("/usr/bin/ditto", [app, join(destination, "Browser.app")]);
  const files = {
    runtime,
    node: "node",
    chromium: join("Browser.app", relative(app, chrome)),
    worker: "dist/modeBWorker.cjs",
    provider: "dist/modeBProvider.cjs",
  };
  const manifest = {};
  for (const [key, path] of Object.entries(files)) {
    const target = join(destination, path);
    await chmod(target, 0o755);
    manifest[key] = {
      path,
      sha256: createHash("sha256")
        .update(await readFile(target))
        .digest("hex"),
    };
  }
  await writeFile(join(destination, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

const timings = createTimings();
const started = performance.now();
const { values: options } = parseArgs({
  options: {
    help: { type: "boolean" },
    build: { type: "boolean" },
    platform: { type: "string", default: "mac" },
    arch: { type: "string", default: "arm64" },
    formats: { type: "string" },
    signing: { type: "string" },
    "core-profile": { type: "string" },
    output: { type: "string" },
    "replace-installed": { type: "string" },
    "installed-evidence": { type: "string" },
    "require-ref": { type: "string", multiple: true },
    identity: { type: "string" },
    "keychain-profile": { type: "string" },
    "dmg-only": { type: "boolean" },
    "skip-tests": { type: "boolean" },
  },
});
if (options.help) {
  console.log(
    "Usage: pnpm --dir clients/gui run dist --platform mac --arch arm64 --formats app|dmg,zip --signing adhoc|developer-id|notarized|none [--core-profile release-local|release|debug] [--output NEW_DIRECTORY] [--replace-installed APP [--installed-evidence PACKAGE_EVIDENCE]] [--require-ref REF]... [--identity ID --keychain-profile PROFILE] [--skip-tests]\n" +
      "dist builds Core and GUI. Only native macOS arm64 is supported. none preserves input signatures; no launch trust is implied. Defaults to adhoc. developer-id signs without notarization (supports --formats app to skip DMG for local replacement); notarized performs Apple acceptance (functional tests may be explicitly skipped). Replacement builds compare the installed GUI source and required refs with HEAD before building. Never publishes. Resume pending Apple work with sign:mac --resume --output OUTPUT/signed.",
  );
  process.exit(0);
}
assert.ok(
  options.platform === "mac" && options.arch === "arm64",
  "Supported GUI target: mac/arm64 only; Linux/Windows and cross-compilation are not implemented",
);
const signing =
  options.signing || (process.env.AREAL_GUI_UNSIGNED_LOCAL === "1" ? "none" : "adhoc");
assert.ok(
  ["none", "adhoc", "developer-id", "notarized"].includes(signing),
  "Invalid --signing mode",
);
assert.ok(!options.formats || !options["dmg-only"], "Choose --formats or --dmg-only");
const formats = (options.formats || (options["dmg-only"] ? "dmg" : "dmg,zip")).split(",");
assert.ok(
  formats.length > 0 &&
    new Set(formats).size === formats.length &&
    formats.every((f) => ["app", "dmg", "zip"].includes(f)) &&
    (!formats.includes("app") || formats.length === 1),
  "--formats must be app, dmg, zip, or dmg,zip",
);
const appOnly = formats.length === 1 && formats[0] === "app";
const notarized = signing === "notarized";
const developerId = signing === "developer-id" || notarized;
assert.ok(
  !options["skip-tests"] || developerId,
  "--skip-tests applies only to Developer ID package acceptance",
);
const identity = options.identity || process.env.CSC_NAME;
const profile = options["keychain-profile"] || process.env.APPLE_KEYCHAIN_PROFILE;
assert.ok(
  developerId || (!options.identity && !options["keychain-profile"]),
  "Signing credentials require --signing developer-id or notarized",
);
if (developerId) {
  assert.ok(
    notarized ? formats.includes("dmg") : appOnly || formats.includes("dmg"),
    notarized
      ? "Notarized acceptance requires a DMG format"
      : "Developer ID acceptance requires --formats app or a DMG format",
  );
  assert.ok(
    identity && (!notarized || profile),
    "Developer ID requires --identity; notarized also requires --keychain-profile (or CSC_NAME/APPLE_KEYCHAIN_PROFILE)",
  );
}
if (process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error("Local package acceptance currently targets macOS arm64");
const release = notarized || process.env.AREAL_GUI_RELEASE === "1";
const unsignedLocal = signing === "none";
const coreProfile =
  options["core-profile"] ||
  process.env.AREAL_CORE_PROFILE ||
  (release ? "release" : options.build ? "release-local" : "debug");
assert.ok(
  ["debug", "release", "release-local"].includes(coreProfile),
  "Invalid --core-profile; expected debug, release, or release-local",
);
if (release) {
  assert.equal(coreProfile, "release", "GUI release requires --core-profile release");
  assert.equal(
    execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(),
    "",
    "GUI release requires a clean source checkout",
  );
}
assert.ok(!(release && unsignedLocal), "Unsigned local packaging cannot enable release mode");
const output = resolve(
  options.output || process.env.AREAL_GUI_PACKAGE_DIR || join(gui, "dist", `local-${Date.now()}`),
);
try {
  await lstat(output);
  throw new Error("Package output already exists; choose a new --output directory");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const checkoutSource = () => ({
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  dirty: !!execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(),
});
const source = checkoutSource();
const requiredRevisions = await checkPackageSources({
  root,
  candidate: source.revision,
  installedApp: options["replace-installed"],
  installedEvidence: options["installed-evidence"],
  requiredRefs: options["require-ref"],
});
if (requiredRevisions.length)
  assert.ok(!source.dirty, "Checking commit coverage requires a clean candidate checkout");
// Explicit command options own child process behavior, rather than inherited mode flags.
process.env.AREAL_GUI_UNSIGNED_LOCAL = unsignedLocal ? "1" : "0";
await mkdir(output, { recursive: true });
const lock = join(gui, "node_modules/.cache/areal-package.lock");
await mkdir(resolve(lock, ".."), { recursive: true });
// 同一工作树的打包只允许一个写者；不删除其他进程持有的锁。
await mkdir(lock);
await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, output }) + "\n");
let cleanup = false;
try {
  const reuseCore = !release;
  const coreArgs = [
    join(root, "scripts/package.py"),
    "--profile",
    coreProfile,
    "--check-inputs",
    ...(unsignedLocal ? ["--unsigned-local"] : []),
    ...(reuseCore ? ["--reuse-core"] : []),
  ];
  if (options.build) {
    process.env.AREAL_CORE_PROFILE = coreProfile;
    const makeTarget =
      coreProfile === "release"
        ? "release"
        : coreProfile === "release-local"
          ? "release-local"
          : "build";
    await timings.measure("core-build", async () => {
      if (!process.env.AREAL_GUI_CORE_BUNDLE) {
        try {
          execFileSync("python3", coreArgs, { cwd: root, stdio: "pipe" });
          return { reused: true };
        } catch {
          /* 输入不匹配或产物损坏时由对应构建入口重建。 */
        }
        execFileSync("make", [makeTarget], { cwd: root, stdio: "inherit" });
        execFileSync("python3", coreArgs, { cwd: root, stdio: "pipe" });
        return { reused: false };
      }
      return { reused: true };
    });
  }
  const guiOutputs = [
    "renderer/dist",
    "packages/ui/dist",
    "packages/client/dist/node",
    "packages/workbench/dist",
    "packages/browser-automation/dist",
    "packages/browser-data/dist",
    "app/src/core/snapshots/build",
    "app/src/ipc/generated",
    "app/src/core/generated",
  ].map((path) => join(gui, path));
  // 依赖同步只执行一次；缓存只替代构建，不替代锁文件安装。同时补齐干净 worktree 下的 remote-relay 依赖。
  await timings.measure("dependencies", async () => {
    execFileSync("make", ["gui-install"], { cwd: root, stdio: "inherit" });
    await ensureRelayDependencies(join(root, "services/remote-relay"));
  });
  const guiBuild = await timings.measure("gui-build", () =>
    cachedBuild({
      receipt: join(gui, "node_modules/.cache/areal-package-gui.json"),
      input: () => guiBuildInput(root),
      outputs: guiOutputs,
      build: () => execFileSync("pnpm", ["--dir", gui, "build"], { cwd: root, stdio: "inherit" }),
    }),
  );
  await withStaging(
    async (staged) => {
      // stageCoreApp 要求新目录；使用临时目录的子目录隔离包管理器发现。
      const appStage = join(staged, "app");
      const dependencies = await timings.measure("stage-app", () =>
        stageCoreApp({ root: gui, destination: appStage }),
      );
      if (process.env.AREAL_GUI_RELAY_CA_CERT) {
        const caPath = resolve(process.env.AREAL_GUI_RELAY_CA_CERT);
        const { normalizeNetworkSetting } = require("@areal/workbench/node/desktop-network");
        normalizeNetworkSetting("httpProxyCaCertPath", caPath);
        await cp(caPath, join(appStage, "node_modules/@areal/workbench/assets/relay-ca.pem"));
      }
      const { githubFeedUrl } = require(join(gui, "app/src/update/config.cjs"));
      const updateConfig = join(staged, "areal-update.json");
      const nativeUpdateConfig = join(staged, "app-update.yml");
      if (release) {
        const dirty = execFileSync("git", ["status", "--porcelain"], {
          cwd: root,
          encoding: "utf8",
        });
        if (dirty.trim()) throw new Error("GUI release requires a clean source checkout");
        await writeFile(
          updateConfig,
          JSON.stringify({ engine: "electron", feedUrl: githubFeedUrl }) + "\n",
        );
        // dir 目标不会生成原生更新元数据；在签名前写入同一权威更新源与稳定缓存名。
        await writeFile(
          nativeUpdateConfig,
          require("yaml").stringify({
            provider: "generic",
            url: githubFeedUrl,
            updaterCacheDirName: "areal-harness-gui-updater",
            useMultipleRangeRequest: false,
          }),
        );
      }
      const bundle = join(output, "areal-core");
      await timings.measure("core-bundle", async () => {
        // 验收可固定已校验的 Core bundle，避免并行 Cargo 构建切换输入字节。
        if (process.env.AREAL_GUI_CORE_BUNDLE) {
          await cp(resolve(process.env.AREAL_GUI_CORE_BUNDLE), bundle, {
            recursive: true,
            errorOnExist: true,
            force: false,
          });
        } else {
          execFileSync(
            "python3",
            [
              join(root, "scripts/package.py"),
              "--profile",
              coreProfile,
              "--output",
              bundle,
              ...(unsignedLocal ? ["--unsigned-local"] : []),
              ...(reuseCore ? ["--reuse-core"] : []),
            ],
            { cwd: root, stdio: "inherit" },
          );
        }
      });
      const { verifyCoreBundle } = require(join(gui, "packages/workbench/node/bundle.cjs"));
      const coreBundle = verifyCoreBundle(output, { hashes: true });
      if (release)
        assert.equal(
          coreBundle.manifest.profile,
          "release",
          "GUI release requires a release Core bundle",
        );
      const icon = await checkIcon();
      const { build, Platform, Arch } = require("electron-builder");
      const relayBundle = await buildRelayResources({
        source: join(root, "services/remote-relay"),
        site: join(gui, "renderer/dist"),
        destination: join(output, "areal-relay"),
        includeAssets: false,
      });
      await timings.measure("electron-package", () =>
        build({
          publish: "never",
          targets: Platform.MAC.createTarget(["dir"], Arch.arm64),
          projectDir: appStage,
          config: {
            appId: "org.areal.harness.gui",
            productName: "AReaL Harness GUI",
            directories: { app: appStage, output: join(output, "package") },
            electronVersion: require("electron/package.json").version,
            electronDist: join(require.resolve("electron/package.json"), "../dist"),
            asar: true,
            asarUnpack: [
              "src/core/snapshots/build/SnapShotAccessibilityWorker.cjs",
              "node_modules/@crowecawcaw/xa11y*/**/*",
            ],
            npmRebuild: false,
            nodeGypRebuild: false,
            files: ["**/*"],
            extraResources: [
              { from: bundle, to: "areal-core" },
              { from: relayBundle.bundleDir, to: "areal-relay", filter: ["**/*"] },
              {
                from: join(relayBundle.bundleDir, "node_modules"),
                to: "areal-relay/node_modules",
              },
              {
                from: join(gui, "renderer/dist"),
                to: "areal-gui",
                filter: ["**/*", "!bundle-analysis.json"],
              },
              ...(release
                ? [
                    { from: updateConfig, to: "areal-update.json" },
                    { from: nativeUpdateConfig, to: "app-update.yml" },
                  ]
                : []),
            ],
            mac: {
              icon,
              identity: null,
              notarize: false,
              category: "public.app-category.developer-tools",
            },
            publish: null,
          },
        }),
      );
      const app = join(output, "package/mac-arm64/AReaL Harness GUI.app");
      // 与实际封装的字节绑定，签名前写入；安装路径和后续原生签名不参与内容身份。
      const resources = join(app, "Contents/Resources");
      const browserManifest = await timings.measure("stage-browser", () => stageBrowser(resources));
      const asar = await readFile(join(resources, "app.asar"));
      const desktopIdentity = createHash("sha256")
        .update(asar)
        .update(JSON.stringify(browserManifest))
        .update(await treeHash([join(resources, "areal-gui")]))
        .digest("hex");
      const packagedSource = checkoutSource();
      if (requiredRevisions.length)
        assert.deepEqual(packagedSource, source, "Candidate checkout changed during packaging");
      // 独立构建允许脏树；若打包中切换了提交，后续替换不能凭起始 SHA 声称源码可追溯。
      source.dirty ||= packagedSource.dirty || packagedSource.revision !== source.revision;
      await writeFile(
        join(resources, "desktop-build.json"),
        JSON.stringify({
          version: 1,
          identity: desktopIdentity,
          source,
          files: { "app.asar": createHash("sha256").update(asar).digest("hex") },
        }) + "\n",
      );
      if (release) {
        const native = require("yaml").parse(
          await readFile(join(app, "Contents/Resources/app-update.yml"), "utf8"),
        );
        assert.equal(native.provider, "generic");
        assert.equal(native.url, githubFeedUrl);
        assert.ok(
          typeof native.updaterCacheDirName === "string" && native.updaterCacheDirName.length > 0,
        );
      }
      // 本机无新增签名模式保留输入签名；Developer ID 模式由后续 sign:mac 直接完成嵌套签名，跳过会被覆盖的 ad-hoc 预签。
      let signatureVerification;
      if (developerId) {
        signatureVerification = { valid: true, delegatedTo: signing };
      } else if (!unsignedLocal) {
        await timings.measure("sign-adhoc", () =>
          signLocalMacOSApp(app, (command, args) =>
            timings.measureSync("sign-adhoc:" + args[0] + ":" + relative(app, args.at(-1)), () =>
              execFileSync(command, args, { stdio: "inherit" }),
            ),
          ),
        );
        signatureVerification = { valid: true };
      } else {
        try {
          execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], {
            stdio: "pipe",
          });
          signatureVerification = { valid: true };
        } catch (error) {
          signatureVerification = {
            valid: false,
            exitCode: error.status,
            detail: String(error.stderr ?? error.message).trim(),
          };
        }
      }
      verifyCoreBundle(join(app, "Contents/Resources"), { hashes: true });
      const archive =
        formats.includes("zip") && !developerId
          ? join(output, "AReaL-Harness-GUI-mac-arm64.zip")
          : undefined;
      if (archive)
        await timings.measure("zip", () =>
          execFileSync("/usr/bin/ditto", [
            "-c",
            "-k",
            "--sequesterRsrc",
            "--keepParent",
            app,
            archive,
          ]),
        );
      const dmg =
        formats.includes("dmg") && !developerId
          ? await timings.measure("dmg", () =>
              buildMacOSDmg({
                app,
                destination: join(output, "AReaL-Harness-GUI-mac-arm64.dmg"),
                volumeName: "AReaL Harness Preview",
                verifySignatures: !unsignedLocal,
              }),
            )
          : undefined;
      if (
        (await guiBuildInput(root)) !== guiBuild.inputHash ||
        (await treeHash(guiOutputs)) !== guiBuild.outputHash
      )
        throw Error("GUI inputs or outputs changed during packaging");
      await writeFile(
        join(output, "package-evidence.json"),
        JSON.stringify(
          {
            target: { platform: options.platform, arch: options.arch },
            formats,
            signingMode: signing,
            source,
            requiredRevisions,
            guiBuild,
            stages: timings.stages,
            archiveSha256: archive
              ? createHash("sha256")
                  .update(await readFile(archive))
                  .digest("hex")
              : undefined,
            app,
            archive,
            dmg,
            dependencies,
            builder: {
              node: process.version,
              executable: process.execPath,
              sha256: createHash("sha256")
                .update(await readFile(process.execPath))
                .digest("hex"),
            },
            core: JSON.parse(await readFile(join(bundle, "manifest.json"), "utf8")),
            signing: unsignedLocal
              ? "No distribution signing; input signatures preserved; native helper build uses ad-hoc signing; local validation only"
              : "Ad-hoc staging only; run sign:mac for Developer ID signing and app/DMG notarization before installation acceptance",
            signatureVerification,
          },
          null,
          2,
        ),
      );
      console.log(
        JSON.stringify({ app, archive, dmg, evidence: join(output, "package-evidence.json") }),
      );

      if (developerId) {
        await timings.measure(notarized ? "notarize" : "developer-id-sign", () =>
          execFileSync(
            process.execPath,
            [
              join(gui, "scripts/notarize-macos.mjs"),
              "--app",
              app,
              "--output",
              join(output, "signed"),
              "--identity",
              identity,
              ...(notarized ? ["--keychain-profile", profile] : ["--no-notarize"]),
              ...(options["skip-tests"] ? ["--skip-tests"] : []),
              ...(appOnly ? ["--app-only"] : !formats.includes("zip") ? ["--dmg-only"] : []),
            ],
            { cwd: root, stdio: "inherit" },
          ),
        );
      }
    },
    () => {
      cleanup = true;
    },
  );
} catch (error) {
  if (Number.isInteger(error.status) && error.status > 0) process.exitCode = error.status;
  throw error;
} finally {
  await rm(lock, { recursive: true, force: true });
  await writeFile(
    join(output, "package-timings.json"),
    JSON.stringify(
      {
        source,
        totalMs: Math.round(performance.now() - started),
        stages: timings.stages,
        stagingCleaned: cleanup,
      },
      null,
      2,
    ) + "\n",
  );
}
