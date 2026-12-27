import { signNativeBrowser } from "./macos-signing-paths.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import {
  cp,
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Ajv } from "ajv";
import type { KeyObject } from "node:crypto";

type Pin = { path: string; sha256: string };
type Entry = { path: string; mode: number } & (
  | { type: "file"; sha256: string }
  | { type: "symlink"; target: string }
);
type Payload = {
  schemaVersion: 1;
  platform: "darwin";
  arch: "arm64";
  minOs: string;
  runtimeAbi: 1;
  securityEpoch: number;
  components: { browserVersion: string; nodeVersion: string; playwrightVersion: string };
  archive: { format: "dmg" | "zip"; sha256: string; maxBytes: number; expandedMaxBytes: number };
  pins: Record<string, Pin & { expectedCodeRequirements: string }>;
  inventory: Entry[];
};
type Descriptor = Payload & {
  signature: {
    keyId: string;
    algorithm: "ed25519";
    payloadSha256: string;
    signatureBase64: string;
  };
};

const gui = resolve(import.meta.dirname, "..");
const root = resolve(gui, "../..");
const require = createRequire(import.meta.url);
const schema = JSON.parse(
  readFileSync(join(root, "schemas/areal-browser-runtime-v1.json"), "utf8"),
);
const validate = new Ajv().compile<Descriptor>(schema);
export const runtimeName = "AReaL Browser Runtime.app";
export const runtimeRoot = "Contents/Resources/areal-browser";
export const descriptorName = "areal-browser-runtime-v1.json";
export const runtimeArchive = "AReaL-Browser-Runtime-macos-arm64.dmg";
export const browserRuntimePinConfigPath = join(root, "schemas/browser-runtime-pin.json");
const PIN_RE = /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=:[0-9a-f]{64}$/;
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const hex64 = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{64}$/.test(v) && !/^0+$/.test(v);

function assertDirectHttpsUrl(s: unknown): string {
  assert.ok(typeof s === "string" && s, "Missing browser runtime download source");
  const bad = /[\s?#\\]|^https:\/\/[^/]*@|^https:\/\/[^/]+:(\/|$)/.test(s);
  const u = bad ? null : URL.parse(s);
  const ok =
    u?.protocol === "https:" && Boolean(u.hostname) && !u.username && !u.password && u.port !== "0";
  return (assert.ok(ok, "Direct HTTPS browser runtime sources are required"), s);
}

function assertValidPin(pin: unknown, msg = "Invalid AREAL_BROWSER_RUNTIME_PIN"): string {
  assert.ok(typeof pin === "string" && PIN_RE.test(pin), msg);
  const [k, d] = pin.split(":");
  const der = Buffer.from(k, "base64");
  const spki =
    der.length === 44 && der.subarray(0, 12).equals(SPKI) && der.toString("base64") === k;
  const key = spki ? createPublicKey({ key: der, format: "der", type: "spki" }) : null;
  return (assert.ok(key?.asymmetricKeyType === "ed25519" && hex64(d), msg), pin);
}

export function loadBrowserRuntimePinConfig(path: string | null = browserRuntimePinConfigPath) {
  if (path === null || !existsSync(path)) return null;
  const c = JSON.parse(readFileSync(path, "utf8"));
  const ok =
    Number.isInteger(c?.schemaVersion) &&
    c.schemaVersion === 1 &&
    c.platform === "darwin" &&
    c.arch === "arm64";
  assert.ok(ok && hex64(c.descriptorSha256) && hex64(c.archiveSha256), "Invalid pin");
  assert.equal(assertValidPin(c.pin, "Invalid pin").split(":")[1], c.descriptorSha256, "Mismatch");
  return (assertDirectHttpsUrl(c.descriptorUrl), assertDirectHttpsUrl(c.archiveUrl), c);
}

export function resolveBrowserRuntimePin(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { configPath?: string | null },
) {
  const [rdir, pkey] = [env.AREAL_BROWSER_RUNTIME_DIR, env.AREAL_BROWSER_PUBLIC_KEY_FILE];
  assert.equal(Boolean(rdir), Boolean(pkey), "RUNTIME_DIR and PUBLIC_KEY_FILE must be paired");
  const cfg = loadBrowserRuntimePinConfig(opts?.configPath);
  if (rdir && pkey) {
    const raw = readFileSync(join(rdir, descriptorName));
    const desc = JSON.parse(raw.toString("utf8"));
    assert.ok(raw.equals(canonicalBytes(desc)), "Noncanonical runtime descriptor");
    const der = createPublicKey(readFileSync(pkey)).export({ type: "spki", format: "der" });
    assert.equal(desc.signature?.keyId, sha(der), "Untrusted browser runtime key");
    const mediaPin = assertValidPin(`${der.toString("base64")}:${sha(raw)}`);
    if (env.AREAL_BROWSER_RUNTIME_PIN !== undefined)
      assert.equal(env.AREAL_BROWSER_RUNTIME_PIN, mediaPin, "Pin mismatch");
    if (cfg && mediaPin === cfg.pin)
      assert.equal(desc.archive?.sha256, cfg.archiveSha256, "Config archiveSha256 mismatch");
    return mediaPin;
  }
  const pin = env.AREAL_BROWSER_RUNTIME_PIN;
  return pin === undefined ? cfg?.pin : assertValidPin(pin);
}

export function runtimeDownloadSources(
  env: NodeJS.ProcessEnv,
  required: boolean,
  opts?: { configPath?: string | null },
) {
  const m = env.AREAL_BROWSER_RUNTIME_MIRROR,
    d = env.AREAL_BROWSER_RUNTIME_DESCRIPTOR_URL,
    a = env.AREAL_BROWSER_RUNTIME_ARCHIVE_URL;
  if (d === undefined && a === undefined && m === undefined) {
    if (!required) return [];
    const cfg = loadBrowserRuntimePinConfig(opts?.configPath);
    if (cfg && resolveBrowserRuntimePin(env, opts) === cfg.pin)
      return [cfg.descriptorUrl, cfg.archiveUrl];
  }
  assert.ok(m === undefined || (d === undefined && a === undefined), "Mirror or URL pair only");
  return (m === undefined ? [d, a] : [m]).map(assertDirectHttpsUrl);
}

export function applyRuntimeBuildEnv(
  env: NodeJS.ProcessEnv,
  required: boolean,
  opts?: { configPath?: string | null },
) {
  const s = runtimeDownloadSources(env, required, opts);
  const unset =
    !env.AREAL_BROWSER_RUNTIME_MIRROR &&
    !env.AREAL_BROWSER_RUNTIME_DESCRIPTOR_URL &&
    !env.AREAL_BROWSER_RUNTIME_ARCHIVE_URL;
  if (s.length === 2 && unset)
    [env.AREAL_BROWSER_RUNTIME_DESCRIPTOR_URL, env.AREAL_BROWSER_RUNTIME_ARCHIVE_URL] = s;
  return s;
}

const fixtureDigest = "0".repeat(64);
const paths = Object.fromEntries(
  Object.entries<{ properties: { path: { const: string } } }>(
    schema.properties.pins.properties,
  ).map(([key, pin]) => [key, pin.properties.path.const]),
);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const compare = (a: Entry, b: Entry) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));

async function hashFile(path: string) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

export async function browserPins(directory: string) {
  const base = await realpath(directory);
  const pins: Record<string, Pin> = {};
  for (const [key, path] of Object.entries(paths)) {
    const target = join(base, path);
    const info = await lstat(target);
    assert.ok(
      info.isFile() &&
        info.nlink === 1 &&
        !(info.mode & 0o6022) &&
        info.mode & 0o100 &&
        (await realpath(target)) === target,
      "Unsafe browser pin: " + path,
    );
    pins[key] = { path, sha256: await hashFile(target) };
  }
  return pins;
}

export async function verifyBrowserPins(directory: string) {
  const pins = await browserPins(directory);
  const manifest = join(directory, "manifest.json");
  assert.ok((await lstat(manifest)).isFile(), "Unsafe browser manifest");
  assert.deepEqual(await json(manifest), pins, "Browser pin mismatch");
  return pins;
}

export async function writeBrowserPins(directory: string) {
  const pins = await browserPins(directory);
  await writeFile(join(directory, "manifest.json"), JSON.stringify(pins, null, 2) + "\n");
  return pins;
}

export async function stageBrowser(resources: string, coreProfile: string) {
  const automation = join(gui, "../../packages/browser-automation");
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
  assert.equal(join("Browser.app", relative(app, chrome)), paths.chromium);
  for (const path of Object.values(paths)) await chmod(join(destination, path), 0o755);
  const browserVersion = execFileSync(
    "/usr/bin/plutil",
    [
      "-extract",
      "CFBundleShortVersionString",
      "raw",
      join(destination, "Browser.app/Contents/Info.plist"),
    ],
    { encoding: "utf8" },
  ).trim();
  const chromium = (await json(join(library, "browsers.json"))).browsers.find(
    (item: { name: string }) => item.name === "chromium",
  );
  assert.equal(browserVersion, chromium.browserVersion);
  const playwrightVersion = (await json(join(library, "package.json"))).version;
  await writeFile(
    join(destination, "versions.json"),
    JSON.stringify({ browserVersion, nodeVersion: process.versions.node, playwrightVersion }) +
      "\n",
  );
  return writeBrowserPins(destination);
}

// 链接本身的权限在不同文件系统上可能是 0777；不跟随链接递归，核对原目标和实际落点。
function localTarget(path: string, target: string) {
  assert.ok(
    !isAbsolute(target) &&
      !target.includes("\\") &&
      !target.split("/").includes("..") &&
      target !== ".",
    "Unsafe symlink: " + path,
  );
}
function uniquePath(seen: Set<string>, path: string) {
  const key = path.normalize("NFC").toLowerCase();
  assert.ok(!seen.has(key), "Duplicate runtime path: " + path);
  seen.add(key);
}
export async function runtimeInventory(directory: string) {
  const base = await realpath(directory);
  const inventory: Entry[] = [],
    seen = new Set<string>();
  let bytes = 0;
  async function visit(path: string) {
    const file = join(base, path);
    const stat = await lstat(file);
    const mode = stat.mode & 0o7777;
    uniquePath(seen, path);
    if (stat.isSymbolicLink()) {
      const target = await readlink(file);
      localTarget(path, target);
      assert.ok((await realpath(file)).startsWith(base + "/"), "Escaping symlink: " + path);
      inventory.push({ path, type: "symlink", mode, target });
      return;
    }
    assert.equal(mode & 0o6022, 0, "Unsafe runtime mode: " + path);
    if (stat.isDirectory()) {
      for (const name of await readdir(file)) await visit(join(path, name));
      return;
    }
    assert.ok(stat.isFile() && stat.nlink === 1, "Unsafe runtime file: " + path);
    bytes += stat.size;
    inventory.push({ path, type: "file", mode, sha256: await hashFile(file) });
  }
  assert.ok((await lstat(directory)).isDirectory());
  await visit("");
  return { inventory: inventory.sort(compare), bytes };
}

export async function verifyRuntimeTree(app: string, descriptor: Descriptor) {
  const { inventory, bytes } = await runtimeInventory(app);
  assert.ok(bytes <= descriptor.archive.expandedMaxBytes, "Runtime expanded size exceeded");
  assert.deepEqual(inventory, descriptor.inventory, "Runtime inventory mismatch");
  const actual = await verifyBrowserPins(join(app, runtimeRoot));
  for (const [name, pin] of Object.entries(actual))
    assert.equal(pin.sha256, descriptor.pins[name].sha256);
}

// v1 只有 ASCII 键和安全整数。保持 Unicode 内容原样，数组顺序由协议确定。
export function canonicalBytes(value: unknown) {
  return Buffer.from(
    JSON.stringify(value, (_, item) =>
      item && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, item[key]]),
          )
        : item,
    ),
  );
}
function keyId(key: KeyObject) {
  assert.equal(key.asymmetricKeyType, "ed25519");
  return sha(key.export({ type: "spki", format: "der" }));
}
export function signDescriptor(payload: Payload, privateKey: KeyObject): Descriptor {
  const bytes = canonicalBytes(payload);
  return {
    ...payload,
    signature: {
      keyId: keyId(createPublicKey(privateKey)),
      algorithm: "ed25519",
      payloadSha256: sha(bytes),
      signatureBase64: sign(null, bytes, privateKey).toString("base64"),
    },
  };
}

export function verifyDescriptor(
  descriptor: unknown,
  publicKey: KeyObject,
  { fixture = false } = {},
) {
  assert.ok(validate(descriptor), "Invalid browser descriptor: " + JSON.stringify(validate.errors));
  const { signature, ...payload } = descriptor;
  const bytes = canonicalBytes(payload);
  assert.equal(signature.keyId, keyId(publicKey), "Untrusted browser runtime key");
  assert.equal(signature.payloadSha256, sha(bytes), "Browser descriptor digest mismatch");
  const raw = Buffer.from(signature.signatureBase64, "base64");
  assert.ok(
    raw.toString("base64") === signature.signatureBase64 && verify(null, bytes, publicKey, raw),
    "Invalid Ed25519 signature",
  );
  assert.equal(payload.archive.sha256 === fixtureDigest, fixture, "Invalid runtime archive digest");
  const files = new Map(),
    seen = new Set<string>();
  let previous;
  for (const entry of payload.inventory) {
    assert.ok(!entry.path.endsWith("/"), "Invalid runtime path");
    uniquePath(seen, entry.path);
    assert.ok(!previous || compare(previous, entry) < 0, "Unsorted runtime inventory");
    previous = entry;
    if (entry.type === "symlink") localTarget(entry.path, entry.target);
    else {
      assert.equal(entry.mode & 0o6022, 0, "Unsafe file mode");
      files.set(entry.path, entry);
    }
  }
  for (const path of ["package.json", "manifest.json", "playwright-core/package.json"])
    assert.ok(files.has(join(runtimeRoot, path)), "Incomplete runtime inventory: " + path);
  for (const [name, pin] of Object.entries(payload.pins)) {
    const file = files.get(join(runtimeRoot, pin.path));
    assert.ok(
      file && file.sha256 === pin.sha256 && file.mode & 0o100,
      "Invalid runtime pin: " + name,
    );
    assert.equal(pin.expectedCodeRequirements === "ad-hoc", fixture, "Invalid signing policy");
  }
  return {
    descriptorSha256: sha(canonicalBytes(descriptor)),
    keyId: signature.keyId,
    platform: payload.platform,
    arch: payload.arch,
    minOs: payload.minOs,
    runtimeAbi: payload.runtimeAbi,
    securityEpoch: payload.securityEpoch,
    components: payload.components,
    archive: payload.archive,
  };
}

export function releasePublicKey() {
  assert.ok(
    process.env.AREAL_BROWSER_PUBLIC_KEY_FILE,
    "Missing trusted AREAL_BROWSER_PUBLIC_KEY_FILE",
  );
  return createPublicKey(readFileSync(process.env.AREAL_BROWSER_PUBLIC_KEY_FILE));
}

export async function readRuntimeContract(
  directory: string,
  fixture = false,
  opts?: { configPath?: string | null },
) {
  const descriptorBytes = await readFile(join(directory, descriptorName));
  const descriptor = JSON.parse(descriptorBytes.toString("utf8"));
  assert.ok(descriptorBytes.equals(canonicalBytes(descriptor)), "Noncanonical runtime descriptor");
  const key = fixture
    ? createPublicKey(await readFile(join(directory, "fixture-public.pem")))
    : releasePublicKey();
  const contract = verifyDescriptor(descriptor, key, { fixture });
  if (fixture) await verifyRuntimeTree(join(directory, runtimeName), descriptor);
  else {
    const cfg = loadBrowserRuntimePinConfig(opts?.configPath);
    if (cfg && contract.descriptorSha256 === cfg.descriptorSha256)
      assert.equal(contract.archive.sha256, cfg.archiveSha256, "Config archiveSha256 mismatch");
    const archive = join(directory, runtimeArchive);
    const info = await lstat(archive);
    assert.ok(
      descriptor.archive.format === "dmg" &&
        info.isFile() &&
        info.size === descriptor.archive.maxBytes,
      "Wrong browser runtime archive",
    );
    assert.equal(
      await hashFile(archive),
      contract.archive.sha256,
      "Browser runtime archive digest mismatch",
    );
  }
  return contract;
}

export function verifyRuntimeRequirement(path: string, requirement: string) {
  // 没有等号时 codesign 会将表达式当作文件路径。
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", "-R", "=" + requirement, path], {
    stdio: "pipe",
  });
}

export async function exportRuntimeDescriptor(directory: string, teamId?: string) {
  const app = join(directory, runtimeName);
  const base = join(app, runtimeRoot);
  const fixture = !teamId;
  const original = await verifyBrowserPins(base);
  const pins: Payload["pins"] = {};
  const identifiers: Record<string, string> = {
    runtime: "org.areal.harness.browser.worker",
    node: "org.areal.harness.browser.node",
    chromium: "com.google.chrome.for.testing",
  };
  for (const [name, pin] of Object.entries(original)) {
    const id = identifiers[name];
    const expectedCodeRequirements = fixture
      ? "ad-hoc"
      : !id
        ? "sealed-resource"
        : `identifier "${id}" and anchor apple generic and certificate leaf[subject.OU] = "${teamId}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`;
    pins[name] = { ...pin, expectedCodeRequirements };
    if (id && !fixture) verifyRuntimeRequirement(join(base, pin.path), expectedCodeRequirements);
  }
  const { inventory, bytes } = await runtimeInventory(app);
  const archive = join(directory, runtimeArchive);
  const file = process.env.AREAL_BROWSER_PRIVATE_KEY_FILE;
  assert.ok(fixture || file, "Missing Ed25519 signing key");
  const privateKey = fixture
    ? generateKeyPairSync("ed25519").privateKey
    : createPrivateKey(await readFile(file!));
  const publicKey = fixture ? createPublicKey(privateKey) : releasePublicKey();
  const descriptor = signDescriptor(
    {
      schemaVersion: 1,
      platform: "darwin",
      arch: "arm64",
      minOs: "15.0",
      runtimeAbi: 1,
      securityEpoch: 1,
      components: await json(join(base, "versions.json")),
      archive: {
        format: fixture ? "zip" : "dmg",
        sha256: fixture ? fixtureDigest : await hashFile(archive),
        maxBytes: fixture ? bytes : (await lstat(archive)).size,
        expandedMaxBytes: bytes,
      },
      pins,
      inventory,
    },
    privateKey,
  );
  verifyDescriptor(descriptor, publicKey, { fixture });
  await verifyRuntimeTree(app, descriptor);
  if (fixture)
    await writeFile(
      join(directory, "fixture-public.pem"),
      publicKey.export({ format: "pem", type: "spki" }),
    );
  await writeFile(join(directory, descriptorName), canonicalBytes(descriptor));
  return readRuntimeContract(directory, fixture);
}

export async function stageRuntimeApp(directory: string, profile: string) {
  assert.ok(process.platform === "darwin" && process.arch === "arm64");
  await mkdir(directory);
  const app = join(directory, runtimeName);
  const contents = join(app, "Contents");
  await mkdir(join(contents, "MacOS"), { recursive: true });
  // 只供 Host 按清单启动内部组件。双击辅助包不能绕过 Host 授权启动浏览器。
  execFileSync(
    "/usr/bin/xcrun",
    [
      "clang",
      "-arch",
      "arm64",
      "-mmacosx-version-min=15.0",
      "-x",
      "c",
      "-",
      "-o",
      join(contents, "MacOS/Runtime"),
    ],
    { input: "int main(void) { return 0; }\n" },
  );
  const plist = join(contents, "Info.plist");
  await writeFile(
    plist,
    JSON.stringify({
      CFBundleIdentifier: "org.areal.harness.browser",
      CFBundleExecutable: "Runtime",
      CFBundlePackageType: "APPL",
      CFBundleName: "AReaL Browser Runtime",
      CFBundleVersion: "1",
      CFBundleShortVersionString: "1.0.0",
      LSMinimumSystemVersion: "15.0",
      LSBackgroundOnly: true,
    }),
  );
  execFileSync("/usr/bin/plutil", ["-convert", "xml1", plist]);
  await stageBrowser(join(contents, "Resources"), profile);
  return app;
}

export async function signBrowserTools({
  directory,
  identity,
  run,
  timestamp = true,
}: {
  directory: string;
  identity: string;
  run: (command: string, args: string[]) => unknown;
  timestamp?: boolean;
}) {
  const initial = await verifyBrowserPins(directory);
  await runtimeInventory(directory);
  const targets = await signNativeBrowser({ directory, identity, run, timestamp }, initial);
  // 脚本只受资源封印保护，原生签名不得改变其输入摘要。
  const signed = await browserPins(directory);
  for (const key of ["provider", "worker"])
    assert.deepEqual(signed[key], initial[key], "Browser script changed during signing");
  await writeFile(join(directory, "manifest.json"), JSON.stringify(signed, null, 2) + "\n");
  await verifyBrowserPins(directory);
  return targets;
}

export async function localRuntime(directory: string, profile: string) {
  const app = await stageRuntimeApp(directory, profile);
  await signBrowserTools({
    directory: join(app, runtimeRoot),
    identity: "-",
    run: execFileSync,
    timestamp: false,
  });
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", app]);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  return exportRuntimeDescriptor(directory);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { output: { type: "string" }, notarized: { type: "boolean" } },
  });
  assert.ok(values.output, "Specify --output NEW_DIRECTORY");
  const output = resolve(values.output);
  if (values.notarized) {
    assert.equal(
      execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim(),
      "",
      "Runtime release requires clean checkout",
    );
    assert.ok(
      process.env.AREAL_BROWSER_PRIVATE_KEY_FILE &&
        process.env.CSC_NAME &&
        process.env.APPLE_KEYCHAIN_PROFILE,
      "Missing runtime release credentials",
    );
    assert.equal(
      keyId(
        createPublicKey(createPrivateKey(readFileSync(process.env.AREAL_BROWSER_PRIVATE_KEY_FILE))),
      ),
      keyId(releasePublicKey()),
    );
  }
  execFileSync("pnpm", ["--dir", gui, "--filter", "@areal/browser-automation", "run", "build"], {
    stdio: "inherit",
  });
  if (!values.notarized) console.log(JSON.stringify(await localRuntime(output, "release-local")));
  else {
    const app = await stageRuntimeApp(output + ".stage", "release");
    const result = spawnSync(
      process.execPath,
      [join(gui, "scripts/notarize-macos.mjs"), "--runtime", "--app", app, "--output", output],
      { stdio: "inherit" },
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}
