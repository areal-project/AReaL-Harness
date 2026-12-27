import test from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, createHash } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  runtimeDownloadSources,
  applyRuntimeBuildEnv,
  loadBrowserRuntimePinConfig,
  resolveBrowserRuntimePin,
  readRuntimeContract,
  signBrowserTools,
  runtimeName,
  runtimeRoot,
  runtimeArchive,
  descriptorName,
  canonicalBytes,
  verifyBrowserPins,
  writeBrowserPins,
  runtimeInventory,
  verifyRuntimeTree,
  verifyRuntimeRequirement,
  signDescriptor,
  verifyDescriptor,
} from "./browser-runtime.mts";
import { createSigningFilter } from "./macos-signing-paths.mjs";
import { dmgPayload } from "./macos-dmg.mjs";
import { prepareBrowserAssets } from "./release-assets.mjs";
import { verifyChannelRuntime } from "./release-channels.mjs";

test("runtime downloads use one mirror or two complete, direct HTTPS URLs", async (t) => {
  const mirror = "https://example.org/releases";
  const descriptor = "https://cdn.example.org/files/metadata";
  const archive = "https://assets.example.org/objects/archive";
  const pair = {
    AREAL_BROWSER_RUNTIME_DESCRIPTOR_URL: descriptor,
    AREAL_BROWSER_RUNTIME_ARCHIVE_URL: archive,
  };
  assert.deepEqual(runtimeDownloadSources({}, false), []);
  assert.deepEqual(runtimeDownloadSources({ AREAL_BROWSER_RUNTIME_MIRROR: mirror }, true), [
    mirror,
  ]);
  assert.deepEqual(runtimeDownloadSources(pair, true), [descriptor, archive]);
  const c = loadBrowserRuntimePinConfig();
  assert.ok(c, "repo browser-runtime-pin.json must exist");
  assert.deepEqual(runtimeDownloadSources({}, true), [c.descriptorUrl, c.archiveUrl]);
  assert.equal(resolveBrowserRuntimePin({}), c.pin);
  const p = "AREAL_BROWSER_RUNTIME_";
  const ov = `MCowBQYDK2VwAyEA${"A".repeat(43)}=:${"a".repeat(64)}`;
  assert.equal(resolveBrowserRuntimePin({ [p + "PIN"]: ov }), ov);
  assert.throws(() => runtimeDownloadSources({ [p + "PIN"]: ov }, true));
  assert.throws(() => resolveBrowserRuntimePin({ [p + "DIR"]: "/nonexistent/dir" }));
  assert.deepEqual(runtimeDownloadSources({ [p + "PIN"]: c.pin, [p + "MIRROR"]: mirror }, true), [
    mirror,
  ]);
  const env = { PATH: process.env.PATH, [p + "PIN"]: c.pin };
  assert.deepEqual(applyRuntimeBuildEnv(env, true), [c.descriptorUrl, c.archiveUrl]);
  const js = `console.log(process.env.${p}DESCRIPTOR_URL+'|'+process.env.${p}ARCHIVE_URL)`;
  assert.equal(
    execFileSync(process.execPath, ["-e", js], { env, encoding: "utf8" }).trim(),
    `${c.descriptorUrl}|${c.archiveUrl}`,
  );
  const pkgSrc = await readFile(join(import.meta.dirname, "package.mjs"), "utf8");
  assert.match(pkgSrc, /applyRuntimeBuildEnv\(process\.env, release\)/);
  const tmp = await mkdtemp(join(tmpdir(), "areal-pin-cfg-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const z = "0".repeat(64);
  const zPin = `MCowBQYDK2VwAyEA${"A".repeat(43)}=:${z}`;
  for (const patch of [
    { schemaVersion: true },
    { descriptorUrl: "https://example.org:invalid/desc" },
    { descriptorUrl: "https://999.999.999.999/d" },
    { archiveUrl: "https://example.org:99999/arch" },
    { archiveSha256: z },
    { pin: c.pin.replace("AlE=:", "AlF=:") },
    { pin: zPin, descriptorSha256: z },
  ]) {
    const f = join(tmp, "bad.json");
    await writeFile(f, JSON.stringify({ ...c, ...patch }));
    assert.throws(() => loadBrowserRuntimePinConfig(f));
  }
  assert.throws(() => runtimeDownloadSources({}, true, { configPath: null }));
  assert.throws(() =>
    runtimeDownloadSources({ ...pair, AREAL_BROWSER_RUNTIME_MIRROR: mirror }, false),
  );
  for (const name of Object.keys(pair)) {
    for (const value of [
      undefined,
      "",
      "invalid",
      "http://example.org/file",
      "https://user@example.org/file",
      "https://999.999.999.999/d",
      mirror + "?q",
      mirror + "#",
      mirror + "?",
    ]) {
      assert.throws(() => runtimeDownloadSources({ ...pair, [name]: value }, false));
    }
  }
});

if (process.platform === "darwin")
  test("codesign evaluates the inline requirement and rejects a mismatched signer", () => {
    verifyRuntimeRequirement("/usr/bin/true", "anchor apple");
    assert.throws(() =>
      verifyRuntimeRequirement("/usr/bin/true", 'identifier "org.example.mismatch"'),
    );
  });

// 公开、可重复的单测密钥，不作为生产信任根。
const key = createPrivateKey({
  format: "der",
  type: "pkcs8",
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 1)]),
});
const pub = createPublicKey(key);
const sha = (value) => createHash("sha256").update(value).digest("hex");
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "runtime-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, runtimeName);
  const base = join(app, runtimeRoot);
  for (const name of [
    "areal-browser-worker",
    "node",
    "dist/modeBWorker.cjs",
    "dist/modeBProvider.cjs",
    "Browser.app/Contents/MacOS/Google Chrome for Testing",
    "Browser.app/Contents/Frameworks/F.framework/Versions/A/Helpers/Test.app/Contents/MacOS/Test",
    "package.json",
    "playwright-core/package.json",
    "playwright-core/lib/index.js",
  ]) {
    const file = join(base, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, Buffer.concat([Buffer.from("cffaedfe", "hex"), Buffer.from(name)]), {
      mode: 0o755,
    });
  }
  await symlink("A", join(base, "Browser.app/Contents/Frameworks/F.framework/Versions/Current"));
  const pins = await writeBrowserPins(base);
  for (const [name, pin] of Object.entries(pins))
    pin.expectedCodeRequirements = ["provider", "worker"].includes(name)
      ? "sealed-resource"
      : 'identifier "org.areal.test" and anchor apple generic and certificate leaf[subject.OU] = "AAAAAAAAAA" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
  const { inventory, bytes } = await runtimeInventory(app);
  const payload = {
    schemaVersion: 1,
    platform: "darwin",
    arch: "arm64",
    minOs: "15.0",
    runtimeAbi: 1,
    securityEpoch: 1,
    components: {
      browserVersion: "147.0.7727.15",
      nodeVersion: "24.22.1",
      playwrightVersion: "1.59.1",
    },
    archive: { format: "dmg", sha256: sha("test"), maxBytes: 4, expandedMaxBytes: bytes },
    pins,
    inventory,
  };
  const signed = signDescriptor(payload, key);
  return { dir, app, base, payload, signed };
}

test("runtime payload uses a deterministic complete helper inventory without Electron", async (t) => {
  const { app, signed, payload, base } = await fixture(t);
  const reversed = Object.fromEntries(Object.entries(payload).reverse());
  assert.deepEqual(signDescriptor(reversed, key), signed);
  assert.deepEqual((await dmgPayload(app, true)).inventory, payload.inventory);
  await assert.rejects(dmgPayload(app, false));
  verifyDescriptor(signed, pub);
  await verifyRuntimeTree(app, signed);
  await writeFile(join(base, "playwright-core/lib/index.js"), "tampered");
  await assert.doesNotReject(verifyBrowserPins(base));
  await assert.rejects(verifyRuntimeTree(app, signed), /inventory mismatch/);
  await writeFile(join(base, "extra"), "extra");
  await assert.rejects(verifyRuntimeTree(app, signed));
});

test("inventory rejects escaping symlinks, unsafe modes, hardlinks and special files", async (t) => {
  const { base, app } = await fixture(t);
  const file = join(base, "node");
  for (const mode of [0o777, 0o4755, 0o775, 0o757]) {
    await chmod(file, mode);
    await assert.rejects(runtimeInventory(app), /Unsafe runtime mode/);
  }
  await chmod(file, 0o755);
  const alias = join(base, "alias");
  await symlink("../../../../outside", alias);
  await assert.rejects(runtimeInventory(app), /Unsafe symlink/);
  await rm(alias);
  await link(file, alias);
  await assert.rejects(runtimeInventory(app), /Unsafe runtime file/);
  await rm(alias);
  execFileSync("mkfifo", [alias]);
  await assert.rejects(runtimeInventory(app), /Unsafe runtime file/);
});

test("bad signatures, malformed paths and detached pin changes are rejected", async (t) => {
  const { payload, signed } = await fixture(t);
  assert.throws(() => verifyDescriptor({ ...signed, securityEpoch: 2 }, pub), /digest mismatch/);
  signed.signature.signatureBase64 = Buffer.alloc(64).toString("base64");
  assert.throws(() => verifyDescriptor(signed, pub), /Ed25519/);
  payload.inventory.reverse();
  assert.throws(() => verifyDescriptor(signDescriptor(payload, key), pub), /Unsorted/);
  payload.inventory.reverse();
  payload.pins.node.sha256 = sha("new");
  assert.throws(() => verifyDescriptor(signDescriptor(payload, key), pub), /Invalid runtime pin/);
  payload.pins.node.path = "../node";
  assert.throws(
    () => verifyDescriptor(signDescriptor(payload, key), pub),
    /Invalid browser descriptor/,
  );
});

test("nested signing pins final bytes and protects aliases before the Electron seal", async (t) => {
  const { app, base } = await fixture(t);
  const before = await verifyBrowserPins(base);
  const run = (_, args) => {
    if (args.includes("--sign") && args.at(-1).endsWith("/node"))
      appendFileSync(args.at(-1), "signed");
  };
  const signed = await signBrowserTools({ directory: base, identity: "fixture", run });
  const after = await verifyBrowserPins(base);
  assert.notEqual(before.node.sha256, after.node.sha256);
  assert.equal(signed.at(-1), join(base, "Browser.app"));
  assert.ok(
    signed.findIndex((path) => path.endsWith("Test.app")) <
      signed.findIndex((path) => path.endsWith("F.framework")),
  );
  const ignore = createSigningFilter({ app, protectedPaths: signed });
  assert.ok(signed.every(ignore));
  assert.ok(
    ignore(
      join(base, "Browser.app/Contents/Frameworks/F.framework/Versions/Current/Helpers/Test.app"),
    ),
  );
  await writeFile(join(base, "node"), "changed");
  await assert.rejects(verifyBrowserPins(base), /pin mismatch/);
  await assert.rejects(
    signBrowserTools({ directory: base, identity: "fixture", run }),
    /pin mismatch/,
  );
});

test("slim assets and channel require the same verified public runtime", async (t) => {
  const { dir, signed } = await fixture(t);
  const contract = verifyDescriptor(signed, pub);
  const metadata = { browserRuntimeMode: "external", browserRuntime: contract };
  await writeFile(join(dir, "desktop-build.json"), JSON.stringify(metadata));
  await assert.rejects(prepareBrowserAssets(dir), /Slim release requires/);
  const keyPath = join(dir, "public.pem");
  await writeFile(keyPath, pub.export({ type: "spki", format: "pem" }));
  const previous = process.env.AREAL_BROWSER_PUBLIC_KEY_FILE;
  process.env.AREAL_BROWSER_PUBLIC_KEY_FILE = keyPath;
  t.after(() => {
    if (previous === undefined) delete process.env.AREAL_BROWSER_PUBLIC_KEY_FILE;
    else process.env.AREAL_BROWSER_PUBLIC_KEY_FILE = previous;
  });
  await writeFile(join(dir, descriptorName), canonicalBytes(signed));
  await writeFile(join(dir, runtimeArchive), "test");
  await writeFile(
    join(dir, "notarization.json"),
    JSON.stringify({
      runtime: true,
      phase: "complete",
      browserRuntime: contract,
      notarization: { zip: { status: "Accepted" }, dmg: { status: "Accepted" } },
    }),
  );
  assert.deepEqual(await prepareBrowserAssets(dir, dir), metadata);
  const k64 = pub.export({ type: "spki", format: "der" }).toString("base64");
  const badP = `MCowBQYDK2VwAyEA${"A".repeat(43)}=:${"b".repeat(64)}`;
  const mEnv = { AREAL_BROWSER_RUNTIME_DIR: dir, AREAL_BROWSER_PUBLIC_KEY_FILE: keyPath };
  assert.throws(() => resolveBrowserRuntimePin({ ...mEnv, AREAL_BROWSER_RUNTIME_PIN: badP }));
  const drift = join(dir, "drift.json");
  const c = loadBrowserRuntimePinConfig();
  const dSha = contract.descriptorSha256;
  await writeFile(
    drift,
    JSON.stringify({
      ...c,
      pin: `${k64}:${dSha}`,
      descriptorSha256: dSha,
      archiveSha256: "b".repeat(64),
    }),
  );
  await assert.rejects(readRuntimeContract(dir, false, { configPath: drift }), /archiveSha256/);
  metadata.artifacts = await Promise.all(
    [runtimeArchive, descriptorName].map(async (name) => {
      const bytes = await readFile(join(dir, name));
      return { name, size: bytes.length, sha256: sha(bytes) };
    }),
  );
  const assets = metadata.artifacts.map(({ name, size, sha256 }) => ({
    name,
    size,
    digest: "sha256:" + sha256,
    state: "uploaded",
  }));
  verifyChannelRuntime(metadata, assets, signed, pub);
  verifyChannelRuntime({ browserRuntimeMode: "bundled" }, []);
  assert.throws(() => verifyChannelRuntime({}, []));
  assert.throws(() => verifyChannelRuntime(metadata, [], signed, pub), /Missing public/);
  assert.throws(() => verifyChannelRuntime(metadata, assets), /Missing signed/);
  assert.throws(
    () => verifyChannelRuntime({ ...metadata, browserRuntime: {} }, assets, signed, pub),
    /runtime mismatch/,
  );
  assets[0].digest = "sha256:" + sha("other");
  assert.throws(() => verifyChannelRuntime(metadata, assets, signed, pub), /digest mismatch/);
  await writeFile(join(dir, runtimeArchive), "evil");
  await assert.rejects(prepareBrowserAssets(dir, dir), /archive digest mismatch/);
});
