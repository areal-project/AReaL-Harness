#!/usr/bin/env node
import assert from "node:assert/strict";
import { createTimings } from "./package-build.mjs";
import { createSigningFilter, signCoreTools } from "./macos-signing-paths.mjs";
import {
  signBrowserTools,
  runtimeInventory,
  runtimeRoot,
  runtimeName,
  runtimeArchive,
  descriptorName,
  verifyBrowserPins,
  exportRuntimeDescriptor,
} from "./browser-runtime.mts";
import { buildMacOSDmg } from "./macos-dmg.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { join, resolve, dirname, basename, sep } from "node:path";
import { homedir } from "node:os";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  appendFileSync,
  realpathSync,
  openSync,
  closeSync,
  unlinkSync,
  rmSync,
  renameSync,
  statSync,
} from "node:fs";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(desktop, "app/package.json"));
const readJSON = (path) => JSON.parse(readFileSync(path, "utf8"));
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
let output, state, lock;
const runId = randomUUID();
const timingEvents = [];
function timingEvent(event) {
  timingEvents.push({ runId, ...event });
  flushTimings();
}
function flushTimings() {
  if (!output || !existsSync(output) || timingEvents.length === 0) return;
  appendFileSync(
    join(output, "notarization-timings.jsonl"),
    timingEvents.map((event) => JSON.stringify(event)).join("\n") + "\n",
  );
  timingEvents.length = 0;
}
const timings = createTimings((stage) => timingEvent({ type: "stage", ...stage }));

function save() {
  flushTimings();
  const path = join(output, "notarization.json");
  writeFileSync(path + ".tmp", JSON.stringify(state, null, 2) + "\n");
  // Same-directory rename leaves the previous complete state after interruption.
  renameSync(path + ".tmp", path);
}
function record(bin, args, result, timing) {
  if (output && existsSync(output))
    appendFileSync(
      join(output, "commands.log"),
      JSON.stringify({
        command: [bin, ...args],
        ...timing,
        exitCode: result.status,
        stdout: String(result.stdout || ""),
        stderr: String(result.stderr || ""),
      }) + "\n",
    );
}
function run(bin, args, options = {}) {
  return timings.measureSync("command:" + basename(bin) + ":" + (args[0] || ""), () =>
    runCommand(bin, args, options),
  );
}
function runCommand(bin, args, { allowed = [0], stdout, env = process.env } = {}) {
  console.error("→ " + basename(bin) + " " + (args[0] || ""));
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const result = spawnSync(bin, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env,
    stdio: ["ignore", stdout ?? "pipe", "pipe"],
  });
  record(bin, args, result, {
    runId,
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - start),
  });
  if (result.error) throw result.error;
  if (result.signal != null) throw new Error(`${basename(bin)} signal ${result.signal}`);
  if (allowed === null) return result;
  assert.ok(
    allowed.includes(result.status),
    basename(bin) +
      " failed (" +
      result.status +
      "): " +
      (result.stderr || result.stdout || "See commands.log"),
  );
  return result;
}
export function stapleIfNeeded(target, runner = run, log = console.error) {
  const r = runner("/usr/bin/xcrun", ["stapler", "validate", target], { allowed: null });
  if (r.error) throw r.error;
  if (r.signal != null) throw new Error(`xcrun stapler validate signal ${r.signal}`);
  assert.equal(typeof r.status, "number", "xcrun stapler validate exited without status");
  if (r.status === 0) {
    log(`${basename(target)}: already stapled, skipping re-staple`);
    return { stapled: false, skipped: true };
  }
  runner("/usr/bin/xcrun", ["stapler", "staple", target]);
  runner("/usr/bin/xcrun", ["stapler", "validate", target]);
  return { stapled: true, skipped: false };
}
export function detectOrphanArealProcesses({ listProcesses, pathExists = existsSync } = {}) {
  const ps = () => execFileSync("/bin/ps", ["-axo", "pid=,comm="], { encoding: "utf8" });
  const rows =
    listProcesses?.() ??
    [...ps().matchAll(/^\s*(\d+)\s+(.+)$/gm)].map((m) => ({ pid: +m[1], comm: m[2].trim() }));
  return rows
    .filter(({ comm }) => comm.startsWith("/") && /^areal(?:-harness)?$/.test(basename(comm)))
    .map(({ pid, comm }) => ({ pid, comm, parentExists: pathExists(dirname(comm)) }))
    .filter(({ comm, parentExists }) => !parentExists || !pathExists(comm));
}
export async function runStartupPreflight(opts = {}) {
  const {
    signing = "notarized",
    identity,
    profile,
    env = process.env,
    desktopBuildPath: dbp,
  } = opts;
  const {
    timeoutMs: ms = 5000,
    listProcesses,
    pathExists = existsSync,
    exec = execFileSync,
  } = opts;
  let { desktopBuild: db } = opts;
  if (dbp !== undefined) {
    assert.ok(existsSync(dbp), "Missing desktop-build.json");
    db = readJSON(dbp);
  }
  if (db !== undefined)
    assert.ok(
      ["external", "bundled"].includes(db?.browserRuntimeMode),
      "Invalid desktop-build.json",
    );
  const checkUrl =
    opts.checkUrl ??
    ((u, t) => fetch(u, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(t) }));
  const orphans = detectOrphanArealProcesses({ listProcesses, pathExists });
  if (orphans.length) {
    const msg = orphans
      .map((o) => `PID ${o.pid} (${o.comm}, parentExists=${o.parentExists})`)
      .join("; ");
    throw new Error(
      `Orphaned areal process(es): ${msg}. Clean up: kill ${orphans.map((o) => o.pid).join(" ")}`,
    );
  }
  let res = {};
  if (signing !== "adhoc" && signing !== "none") {
    assert.ok(identity && identity !== "-", "A Developer ID Application identity is required");
    const inv = exec("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], {
      encoding: "utf8",
    });
    const hits = [...inv.matchAll(/([A-F0-9]{40}) "([^"]+)"/g)].filter(
      (m) => m[1] === identity || m[2] === identity,
    );
    assert.equal(hits.length, 1, "Identity must match one valid keychain certificate");
    const teamId = /^Developer ID Application: .+ \(([A-Z0-9]{10})\)$/.exec(hits[0][2])?.[1];
    assert.ok(teamId, "The certificate must be Developer ID Application");
    res = { identity: hits[0][1], identityName: hits[0][2], teamId };
  }
  if (signing === "notarized") {
    assert.ok(profile && !profile.startsWith("-"), "A Keychain profile is required");
    const argv = [
      "notarytool",
      "history",
      "--keychain-profile",
      profile,
      "--output-format",
      "json",
    ];
    exec("/usr/bin/xcrun", argv, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: ms,
    });
  }
  const hex64 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v) && !/^0+$/.test(v);
  const [dir, pin, m, dUrl, aUrl] = "DIR PIN MIRROR DESCRIPTOR_URL ARCHIVE_URL"
    .split(" ")
    .map((k) => env[`AREAL_BROWSER_RUNTIME_${k}`]);
  const formalExternal = signing === "notarized" && db?.browserRuntimeMode === "external";
  const need = Boolean(
    formalExternal || dir || (db?.browserRuntimeMode === "external" && db?.browserRuntime),
  );
  if (need || pin || m || dUrl || aUrl) {
    let expD = db?.browserRuntime?.descriptorSha256;
    const expA = db?.browserRuntime?.archive?.sha256;
    if (formalExternal) {
      assert.ok(
        hex64(expD) && hex64(expA),
        "Notarized external build requires complete browserRuntime contract",
      );
    }
    if (pin) {
      assert.match(pin, /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=:[0-9a-f]{64}$/, "Invalid pin");
      const [k, dg] = pin.split(":");
      assert.ok(Buffer.from(k, "base64").toString("base64") === k && !/^0+$/.test(dg), "Pin");
      if (expD) assert.equal(dg, expD, "Runtime pin mismatch");
      expD = dg;
    }
    if (need) {
      assert.ok(dir, "External runtime mode requires AREAL_BROWSER_RUNTIME_DIR");
      const [dp, ap, sp] = [descriptorName, runtimeArchive, "SHA256SUMS.txt"].map((f) =>
        join(dir, f),
      );
      assert.ok(existsSync(dp), `Missing runtime descriptor: ${descriptorName}`);
      assert.ok(existsSync(ap), `Missing runtime archive: ${runtimeArchive}`);
      const [dH, aH, pA] = [hash(dp), hash(ap), readJSON(dp)?.archive?.sha256];
      assert.ok(hex64(pA), `Invalid runtime descriptor archive digest: ${descriptorName}`);
      assert.equal(aH, pA, "Archive mismatch");
      if (formalExternal || expD !== undefined) {
        assert.ok(hex64(expD), "Invalid expected descriptor sha256");
        assert.equal(dH, expD, "Descriptor mismatch");
      }
      if (formalExternal || expA !== undefined) {
        assert.ok(hex64(expA), "Invalid expected archive sha256");
        assert.equal(aH, expA, "Archive mismatch");
      }
      if (existsSync(sp)) {
        const re = /^([0-9a-f]{64})\s+\*?(.+)$/gm;
        const sums = new Map(
          [...readFileSync(sp, "utf8").matchAll(re)].map((x) => [x[2].trim(), x[1]]),
        );
        for (const [n, a] of [
          [descriptorName, dH],
          [runtimeArchive, aH],
        ]) {
          assert.ok(sums.has(n), `Missing SHA256SUMS.txt entry: ${n}`);
          assert.equal(sums.get(n), a, `SHA256SUMS.txt mismatch: ${n}`);
        }
      }
    }
    assert.ok(!m || (!dUrl && !aUrl), "Choose mirror or descriptor/archive URLs");
    const base = m?.replace(/\/+$/, "");
    const urls = base
      ? [`${base}/${descriptorName}`, `${base}/${runtimeArchive}`]
      : dUrl || aUrl
        ? [dUrl, aUrl]
        : [];
    for (const url of urls) {
      const bad = !url || /[\s?#\\]|^https:\/\/[^/]*@|^https:\/\/[^/]+:(\/|$)/.test(url);
      const u = bad ? null : URL.parse(url);
      assert.ok(
        u?.protocol === "https:" && u.hostname && !u.username && !u.password && u.port !== "0",
      );
      assert.equal((await checkUrl(url, ms)).status, 200, `Expected HEAD 200: ${url}`);
    }
  }
  return { ...res, orphans: [] };
}
function takeLock() {
  try {
    lock = openSync(join(output, ".notarize-lock"), "wx");
  } catch {
    throw new Error(
      "Output is locked. Confirm its previous process stopped before removing .notarize-lock.",
    );
  }
  writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
}
function summary() {
  return {
    status: state.phase,
    output,
    signingMode: state.noNotarize ? "developer-id" : "notarized",
    submissions: state.notarization,
    artifacts: state.artifacts,
    packagedGui: state.packagedGui,
    packagedModelSelection: state.packagedModelSelection,
    historyPreflight: state.historyPreflight,
  };
}
function assertApp() {
  const app = join(output, state.appName);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  const detail = run("/usr/bin/codesign", ["--display", "--verbose=4", app]).stderr;
  assert.ok(detail.includes("TeamIdentifier=" + state.teamId), "App signing Team changed");
  assert.ok(detail.includes("flags=0x10000(runtime)"), "App must use Hardened Runtime");
  const cdhash = /^CDHash=(.+)$/m.exec(detail)?.[1];
  assert.ok(cdhash, "Missing app CodeDirectory hash");
  if (state.cdhash) assert.equal(cdhash, state.cdhash, "Signed app changed after submission");
  else {
    state.cdhash = cdhash;
    save();
  }
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      help: { type: "boolean" },
      app: { type: "string" },
      output: { type: "string" },
      identity: { type: "string" },
      "keychain-profile": { type: "string" },
      "history-source": { type: "string" },
      runtime: { type: "boolean" },
      resume: { type: "boolean" },
      "skip-tests": { type: "boolean" },
      "no-notarize": { type: "boolean" },
      "dmg-only": { type: "boolean" },
      "app-only": { type: "boolean" },
      "wait-seconds": { type: "string", default: "60" },
    },
  });
  if (options.help) {
    console.log(
      "Usage: node clients/gui/scripts/notarize-macos.mjs\n" +
        "  --app /absolute/AReaL\\ Harness.app --output /absolute/new-directory\n" +
        '  --identity "Developer ID Application: Name (TEAMID)" --keychain-profile profile\n' +
        "  [--wait-seconds 60]\n\n" +
        "  [--history-source /absolute/areal-core] (default: installed GUI history)\n\n" +
        "Resume: --resume --output /absolute/existing-directory [--wait-seconds 60]\n" +
        "Identity/profile can also use CSC_NAME / APPLE_KEYCHAIN_PROFILE.\n" +
        "Requires macOS arm64, installed project dependencies and an existing\n" +
        "AReaL Core GUI .app. Copies input; produces signed ZIP/DMG and JSON evidence. Notarization requires Xcode notarytool.\n" +
        "[--no-notarize] signs locally without Apple submission; functional journeys are selected separately.\n" +
        "[--skip-tests] skips history/desktop/model acceptance, recorded in evidence; artifact checks still run.\n" +
        "Exit 0: complete; 2: Apple still processing (resume); 1: failed, inspect logs.\n" +
        "Never publishes, changes update feeds, creates credentials, or replaces the source app.",
    );
    return;
  }
  assert.equal(process.platform, "darwin", "macOS is required");
  assert.equal(process.arch, "arm64", "Only native macOS arm64 is supported");
  assert.ok(!options.resume || !options["no-notarize"], "Resume uses the saved signing mode");
  assert.ok(!options["app-only"] || options["no-notarize"], "--app-only requires --no-notarize");
  assert.ok(!(options["app-only"] && options["dmg-only"]), "Choose --app-only or --dmg-only");
  assert.ok(options.output, "--output is required");
  const wait = Number(options["wait-seconds"]);
  assert.ok(Number.isInteger(wait) && wait >= 1 && wait <= 3600, "--wait-seconds must be 1..3600");
  const requestedOutput = resolve(options.output);
  if (options.resume) {
    assert.ok(
      !options.app &&
        !options.identity &&
        !options["keychain-profile"] &&
        !options["history-source"],
      "Resume uses the saved app, identity and profile; do not provide replacements",
    );
    output = realpathSync(requestedOutput);
    state = readJSON(join(output, "notarization.json"));
    assert.equal(state.schema, 1, "Unsupported state schema");
    assert.equal(state.output, output, "Resume in the original output directory");
    takeLock();
    assert.notEqual(
      state.phase,
      "preparing",
      "Signing was interrupted. Inspect logs and start with a new output directory.",
    );
    assert.equal(
      state.historyPreflight?.passed === true ||
        state.skipTests === true ||
        state.noNotarize === true,
      true,
      "Candidate has no pre-sign history acceptance; start a new signing run",
    );
    if (state.phase === "complete") {
      for (const [name, artifact] of Object.entries(state.artifacts)) {
        assert.equal(
          hash(join(output, name)),
          artifact.sha256,
          "Completed artifact changed: " + name,
        );
      }
      console.log(JSON.stringify(summary(), null, 2));
      return;
    }
    if (options["skip-tests"]) {
      state.skipTests = true;
      save();
    }
    assertApp();
  } else {
    // All preflight checks precede output creation or changes to the input app.
    assert.ok(!existsSync(requestedOutput), "Output already exists; use --resume for a known run");
    assert.ok(options.app, "--app is required");
    const source = realpathSync(resolve(options.app));
    assert.ok(source.endsWith(".app"), "--app must be an application bundle");
    output = join(realpathSync(dirname(requestedOutput)), basename(requestedOutput));
    assert.ok(!output.startsWith(source + sep), "Output must not be inside the source app");
    const appName = basename(source);
    const info = JSON.parse(
      execFileSync(
        "/usr/bin/plutil",
        ["-convert", "json", "-o", "-", join(source, "Contents/Info.plist")],
        { encoding: "utf8" },
      ),
    );
    const runtime = options.runtime === true;
    assert.equal(
      info.CFBundleIdentifier,
      runtime ? "org.areal.harness.browser" : "org.areal.harness.gui",
      "Unexpected application identifier",
    );
    if (runtime) {
      assert.equal(appName, runtimeName);
      assert.ok(!options["no-notarize"], "Distribution runtime requires notarization");
      await runtimeInventory(source);
      await verifyBrowserPins(join(source, runtimeRoot));
    }
    assert.match(
      info.CFBundleShortVersionString,
      /^[0-9A-Za-z][0-9A-Za-z.+-]*$/,
      "Invalid app version",
    );
    if (!runtime)
      assert.ok(
        existsSync(join(source, "Contents/Frameworks/Electron Framework.framework")),
        "Missing Electron framework",
      );
    const manifestRelative = "Contents/Resources/areal-core/manifest.json";
    const inputManifestSha256 = runtime ? undefined : hash(join(source, manifestRelative));
    const manifest = runtime ? undefined : readJSON(join(source, manifestRelative));
    if (!runtime) {
      assert.equal(manifest.apiVersion, "areal.core.v1", "Missing Core bundle");
      assert.equal(
        manifest.platform,
        "darwin/arm64",
        "This command currently supports macOS arm64 packages",
      );
    }
    const identity = options.identity || process.env.CSC_NAME;
    const profile = options["keychain-profile"] || process.env.APPLE_KEYCHAIN_PROFILE;
    const signing = options["no-notarize"] ? "developer-id" : "notarized";
    const pf = { signing, identity, profile, env: process.env };
    if (!runtime) pf.desktopBuildPath = join(source, "Contents/Resources/desktop-build.json");
    const preflight = await timings.measure("startup-preflight", () => runStartupPreflight(pf));
    let historyPreflight = "skipped-by-request";
    if (!runtime && !options["skip-tests"] && !options["no-notarize"]) {
      // 在访问签名身份、Apple 或创建输出前，使用候选包验证私有历史副本。
      const historySource = resolve(
        options["history-source"] ||
          join(homedir(), "Library/Application Support/AReaL Harness GUI/areal-core"),
      );
      const history = run(process.execPath, [
        join(desktop, "scripts/history-copy-smoke.mjs"),
        "--source",
        historySource,
        "--executable",
        join(source, "Contents/MacOS/AReaL Harness GUI"),
      ]);
      historyPreflight = JSON.parse(history.stdout.trim().split("\n").at(-1));
      assert.equal(historyPreflight.passed, true, "History preflight failed");
      const historyEvidence = readJSON(historyPreflight.evidence);
      assert.equal(historyEvidence.passed, true);
      assert.equal(
        historyEvidence.coreSha256,
        manifest.files["bin/areal"],
        "History preflight used a different Core",
      );
      assert.equal(
        hash(join(source, manifestRelative)),
        inputManifestSha256,
        "Input manifest changed during preflight",
      );
      assert.equal(
        hash(join(source, "Contents/Resources/areal-core/bin/areal")),
        historyEvidence.coreSha256,
        "Core changed during preflight",
      );
    }
    const builderRequire = createRequire(require.resolve("electron-builder"));
    const { signAsync } = builderRequire("@electron/osx-sign");
    mkdirSync(output);
    takeLock();
    state = {
      schema: 1,
      phase: "preparing",
      output,
      source,
      appName,
      version: info.CFBundleShortVersionString,
      bundleId: info.CFBundleIdentifier,
      identity: preflight.identity,
      identityName: preflight.identityName,
      teamId: preflight.teamId,
      profile,
      runtime,
      coreSourceRevision: manifest?.sourceRevision,
      inputManifestSha256,
      historyPreflight,
      noNotarize: options["no-notarize"] === true,
      skipTests: runtime || options["skip-tests"] === true,
      dmgOnly: runtime || options["dmg-only"] === true,
      appOnly: options["app-only"] === true,
      notarization: {},
      startedAt: new Date().toISOString(),
    };
    save();
    const app = join(output, appName);
    timings.measureSync("copy-app", () => run("/usr/bin/ditto", [source, app]));
    const browser = join(app, runtimeRoot);
    const desktopBuild = join(app, "Contents/Resources/desktop-build.json");
    if (!runtime) state.desktopBuildSha256 = hash(desktopBuild);
    const external =
      !runtime &&
      existsSync(desktopBuild) &&
      readJSON(desktopBuild).browserRuntimeMode === "external";
    assert.equal(existsSync(browser), !external, "Browser runtime mode mismatch");
    const signedBrowser = external
      ? []
      : await timings.measure("sign-browser", () =>
          signBrowserTools({
            directory: browser,
            identity: state.identity,
            run,
            timestamp: !state.noNotarize,
          }),
        );
    if (runtime) {
      run("/usr/bin/codesign", [
        "--force",
        "--sign",
        state.identity,
        "--timestamp",
        "--options",
        "runtime",
        app,
      ]);
    } else {
      const core = join(app, "Contents/Resources/areal-core");
      const ignored = await timings.measure("sign-core", () =>
        signCoreTools({
          directory: core,
          manifest,
          identity: state.identity,
          run,
          timestamp: !state.noNotarize,
        }),
      );
      writeFileSync(join(app, manifestRelative), JSON.stringify(manifest, null, 2) + "\n");
      await timings.measure("sign-electron", () =>
        signAsync({
          app,
          identity: state.identity,
          platform: "darwin",
          type: "distribution",
          gatekeeperAssess: false,
          preAutoEntitlements: false,
          preEmbedProvisioningProfile: false,
          ...(state.noNotarize ? { timestamp: "none" } : {}),
          ignore: createSigningFilter({ app, protectedPaths: [...ignored, ...signedBrowser] }),
          optionsForFile: (path) => {
            // 目标开始点用于区分扫描与逐文件签名；不冒充内部 codesign 的精确结束时间。
            timingEvent({ type: "sign-target", path, startedAt: new Date().toISOString() });
            return {
              hardenedRuntime: true,
              entitlements: join(desktop, "scripts/entitlements.mac.plist"),
              ...(state.noNotarize ? { timestamp: "none" } : {}),
            };
          },
        }),
      );
    }
    timings.measureSync("verify-signed-app", assertApp);
    if (!external) await verifyBrowserPins(browser);
    if (!runtime)
      assert.equal(
        hash(desktopBuild),
        state.desktopBuildSha256,
        "Desktop runtime contract changed while signing",
      );
    // 外层签名不得改变已签 Core 的字节；在任何 Apple 上传前检查，失败保留现场。
    if (!state.runtime)
      timings.measureSync("verify-core-bundle", () =>
        require(join(desktop, "packages/workbench/node/bundle.cjs")).verifyCoreBundle(
          join(app, "Contents/Resources"),
          { hashes: true },
        ),
      );
    if (!state.noNotarize)
      timings.measureSync("archive-app-submission", () =>
        run("/usr/bin/ditto", [
          "-c",
          "-k",
          "--keepParent",
          app,
          join(output, "app-submission.zip"),
        ]),
      );
    state.phase = "signed";
    save();
  }

  async function notarize(kind, archive) {
    const receiptPath = join(output, kind + "-submission.json");
    const previous = state.notarization[kind];
    // 旧的运行时导出会在写描述符前删除临时 ZIP。仅在两个提交均已通过时，
    // 用原始提交回执与 Apple 日志核对已删除的 ZIP，最终 DMG 仍须完整复验。
    const removedZip =
      kind === "zip" &&
      state.runtime &&
      state.phase === "finalizing" &&
      state.notarization.dmg?.status === "Accepted" &&
      !existsSync(archive);
    if (removedZip) {
      assert.equal(previous?.status, "Accepted");
      assert.match(previous.sha256, /^[a-f0-9]{64}$/);
      assert.equal(readJSON(receiptPath).id, previous.id, "Original ZIP submission mismatch");
    }
    const sha256 = removedZip ? previous.sha256 : hash(archive);
    if (previous) assert.equal(previous.sha256, sha256, "Submitted archive bytes changed: " + kind);
    else {
      state.notarization[kind] = { sha256, status: "Prepared" };
      save();
    }
    if (!existsSync(receiptPath)) {
      // Write Apple's stdout directly to a pre-created receipt. If interrupted
      // after upload, an empty receipt blocks duplicate submission on resume.
      const fd = openSync(receiptPath, "wx");
      try {
        const result = run(
          "/usr/bin/xcrun",
          [
            "notarytool",
            "submit",
            archive,
            "--keychain-profile",
            state.profile,
            "--output-format",
            "json",
          ],
          { stdout: fd, allowed: [0, 69] },
        );
        if (
          result.status === 69 &&
          /No Keychain password item found for profile:/.test(result.stderr) &&
          statSync(receiptPath).size === 0
        ) {
          // This observed failure is before authentication/upload. Unlike an
          // unknown interrupted submission it is safe to retry after setup.
          unlinkSync(receiptPath);
        }
        assert.equal(result.status, 0, "Apple upload failed: " + result.stderr);
      } finally {
        closeSync(fd);
      }
    }
    let receipt;
    try {
      receipt = readJSON(receiptPath);
    } catch {
      throw new Error(
        "Incomplete Apple upload receipt: " +
          receiptPath +
          ". Recover the submission ID using notarytool history/info before resuming; do not upload again blindly.",
      );
    }
    assert.match(receipt.id || "", /^[0-9a-f-]{36}$/i, "Invalid Apple submission ID");
    state.notarization[kind].id = receipt.id;
    save();
    const logPath = join(output, kind + "-notary-log.json");
    if (state.notarization[kind].status !== "Accepted") {
      const result = run(
        "/usr/bin/xcrun",
        [
          "notarytool",
          "wait",
          receipt.id,
          "--keychain-profile",
          state.profile,
          "--timeout",
          wait + "s",
          "--output-format",
          "json",
        ],
        { allowed: [0, 1, 124] },
      );
      if (result.status === 124) {
        state.notarization[kind].status = "In Progress";
        save();
        console.log(JSON.stringify(summary(), null, 2));
        process.exitCode = 2;
        return false;
      }
      const status = JSON.parse(result.stdout);
      state.notarization[kind].status = status.status;
      save();
      run("/usr/bin/xcrun", [
        "notarytool",
        "log",
        receipt.id,
        "--keychain-profile",
        state.profile,
        logPath,
      ]);
      assert.equal(status.status, "Accepted", "Apple rejected " + kind + "; inspect " + logPath);
    }
    if (!existsSync(logPath)) {
      run("/usr/bin/xcrun", [
        "notarytool",
        "log",
        receipt.id,
        "--keychain-profile",
        state.profile,
        logPath,
      ]);
    }
    const log = readJSON(logPath);
    assert.equal(log.jobId, receipt.id, "Apple log submission mismatch");
    assert.equal(log.sha256, sha256, "Apple log archive digest mismatch");
    assert.equal(log.status, "Accepted", "Apple log is not accepted");
    return true;
  }

  const app = join(output, state.appName);
  const stem = "AReaLHarness-" + state.version + "-macos-arm64";
  const zip = join(output, stem + ".zip"),
    dmg = join(output, state.runtime ? runtimeArchive : stem + ".dmg"),
    dmgOnly = state.dmgOnly === true,
    appOnly = state.appOnly === true;
  if (
    !state.noNotarize &&
    !(await timings.measure("notarize-app", () =>
      notarize("zip", join(output, "app-submission.zip")),
    ))
  )
    return;
  if (state.phase === "signed") {
    if (!state.noNotarize) {
      stapleIfNeeded(app);
      assertApp();
      run("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", app]);
    }
    if (!state.runtime)
      timings.measureSync("verify-core-bundle", () =>
        require(join(desktop, "packages/workbench/node/bundle.cjs")).verifyCoreBundle(
          join(app, "Contents/Resources"),
          { hashes: true },
        ),
      );
    if (options["skip-tests"] || state.skipTests || state.noNotarize) {
      state.packagedGui = "skipped-by-request";
      state.packagedModelSelection = "skipped-by-request";
    } else {
      run(process.execPath, [join(desktop, "scripts/migration-smoke.mjs")], {
        env: {
          ...process.env,
          AREAL_GUI_EXECUTABLE: join(app, "Contents/MacOS/AReaL Harness GUI"),
        },
      });
      state.packagedGui = "passed";
      run(process.execPath, [join(desktop, "scripts/model-selection-smoke.mjs")], {
        env: {
          ...process.env,
          AREAL_GUI_EXECUTABLE: join(app, "Contents/MacOS/AReaL Harness GUI"),
        },
      });
      state.packagedModelSelection = "passed";
    }
    if (appOnly && state.noNotarize) {
      state.artifacts = {};
      state.phase = "complete";
      state.completedAt = new Date().toISOString();
      save();
      console.log(JSON.stringify(summary(), null, 2));
      return;
    }
    save();
    // These paths belong to this locked run and may contain interrupted output.
    for (const path of [zip, dmg]) rmSync(path, { recursive: true, force: true });
    if (!dmgOnly)
      timings.measureSync("archive-final-zip", () =>
        run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, zip]),
      );
    state.dmgExport = await timings.measure("build-dmg", () =>
      buildMacOSDmg({
        app,
        destination: dmg,
        runtime: state.runtime,
        volumeName: state.runtime ? "AReaL Browser Runtime" : "AReaL Harness " + state.version,
      }),
    );
    run("/usr/bin/codesign", ["--force", "--sign", state.identity, "--timestamp", dmg]);
    run("/usr/bin/codesign", ["--verify", "--strict", dmg]);
    const detail = run("/usr/bin/codesign", ["--display", "--verbose=4", dmg]).stderr;
    state.dmgCdhash = /^CDHash=(.+)$/m.exec(detail)?.[1];
    assert.ok(state.dmgCdhash, "Missing DMG CodeDirectory hash");
    if (!dmgOnly) state.zipSha256 = hash(zip);
    state.phase = "packaged";
    save();
  }
  if (!dmgOnly) assert.equal(hash(zip), state.zipSha256, "Final ZIP changed");
  run("/usr/bin/codesign", ["--verify", "--strict", dmg]);
  const dmgDetail = run("/usr/bin/codesign", ["--display", "--verbose=4", dmg]).stderr;
  assert.equal(/^CDHash=(.+)$/m.exec(dmgDetail)?.[1], state.dmgCdhash, "Signed DMG changed");

  if (!state.noNotarize) {
    if (
      state.phase !== "finalizing" &&
      !(await timings.measure("notarize-dmg", () => notarize("dmg", dmg)))
    )
      return;
    const dmgLog = readJSON(join(output, "dmg-notary-log.json"));
    assert.equal(dmgLog.status, "Accepted", "DMG must have an accepted Apple receipt");
    assert.equal(dmgLog.sha256, state.notarization.dmg.sha256, "DMG receipt digest mismatch");
    // Stapling changes DMG bytes. Persist the finalization boundary so a retry
    // after this point validates the ticket instead of comparing upload bytes.
    state.phase = "finalizing";
    save();
    stapleIfNeeded(dmg);
    run("/usr/bin/codesign", ["--verify", "--strict", dmg]);
    run("/usr/sbin/spctl", [
      "--assess",
      "--type",
      "open",
      "--context",
      "context:primary-signature",
      "--verbose=2",
      dmg,
    ]);
  }
  const mount = join(output, "verify-mount");
  mkdirSync(mount, { recursive: true });
  run("/usr/bin/hdiutil", ["attach", dmg, "-readonly", "-nobrowse", "-mountpoint", mount]);
  let failure;
  try {
    const inside = join(mount, state.appName);
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", inside]);
    if (state.runtime) {
      assert.deepEqual(
        await runtimeInventory(inside),
        await runtimeInventory(app),
        "Final runtime DMG changed",
      );
      await verifyBrowserPins(join(inside, runtimeRoot));
    }
    if (!state.noNotarize) {
      run("/usr/bin/xcrun", ["stapler", "validate", inside]);
      run("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", inside]);
    }
  } catch (error) {
    failure = error;
  } finally {
    try {
      run("/usr/bin/hdiutil", ["detach", mount]);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  const artifactPaths = dmgOnly ? [dmg] : [zip, dmg];
  if (state.runtime) {
    state.browserRuntime = await exportRuntimeDescriptor(output, state.teamId);
    artifactPaths.push(join(output, descriptorName));
  }
  state.artifacts = Object.fromEntries(
    artifactPaths.map((path) => [basename(path), { sha256: hash(path) }]),
  );
  writeFileSync(
    join(output, "SHA256SUMS.txt"),
    Object.entries(state.artifacts)
      .map(([name, value]) => value.sha256 + "  " + name + "\n")
      .join(""),
  );
  state.phase = "complete";
  state.completedAt = new Date().toISOString();
  save();
  if (dmgOnly) rmSync(join(output, "app-submission.zip"), { force: true });
  console.log(JSON.stringify(summary(), null, 2));
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    if (lock !== undefined) {
      closeSync(lock);
      unlinkSync(join(output, ".notarize-lock"));
    }
  }
}
