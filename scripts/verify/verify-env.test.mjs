import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildIsolatedEnv, checkBuildIdentity, readHostIdentity } from "./verify-env.mjs";

const staleCore = "Core/Runtime build inputs differ from checkout; rebuild and deploy";
const staleGui = "Renderer build inputs differ from checkout; run make gui-build";
const root = resolve(import.meta.dirname, "../..");

for (const [coreBin, message, command] of [
  ["target/debug/areal", staleGui, "make gui-build"],
  ["target/debug/areal", staleCore, "make build"],
  ["target/release/areal", staleCore, "make release"],
  ["target/release-local/areal", "Core build-info differs from checkout inputs", "make release-local"],
  ["/Applications/Example App.app/Contents/Resources/bin/areal", staleCore,
    "pnpm --dir clients/gui run dist:local --replace-installed '/Applications/Example App.app'"],
  ["target/debug/areal", "startup probe failed: inspect signal/exitCode", null],
]) {
  test(`failed doctor preserves evidence and suggests ${command ?? "no rebuild"}`, async (t) => {
    const evidenceDir = await mkdtemp(join(tmpdir(), "verify-env-"));
    t.after(() => rm(evidenceDir, { recursive: true, force: true }));
    const report = JSON.stringify({ passed: false, errors: [message], components: {} });
    const session = { evidenceDir, coreBin: resolve(root, coreBin) };
    const check = await checkBuildIdentity(session, async (_, args) => {
      await writeFile(args.at(-1), report);
      throw Object.assign(new Error("exit 1"), { stdout: report });
    });
    assert.equal(check.passed, false);
    assert.equal(await readFile(check.report, "utf8"), report);
    assert.deepEqual(check.errors, [message]);
    assert.deepEqual(check.remediationCommands, command ? [command] : []);
  });
}

test("doctor invocation failure without a report stays failed", async () => {
  const check = await checkBuildIdentity({ coreBin: "/missing", evidenceDir: tmpdir() }, async () => {
    throw new Error("python unavailable");
  });
  assert.equal(check.passed, false);
  assert.match(check.errors[0], /python unavailable/);
  assert.deepEqual(check.remediationCommands, []);
});

test("buildIsolatedEnv aligns Host V2 harness and config homes to registry", () => {
  const scratch = "/tmp/areal-v-unit-test";
  const configPath = join(scratch, "registry", "config.toml");
  const env = buildIsolatedEnv(scratch, "/abs/areal", configPath);
  const registry = join(scratch, "registry");
  assert.equal(env.AREAL_HARNESS_HOME, registry);
  assert.equal(env.AREAL_HARNESS_SERVICE_HOME, registry);
  assert.equal(env.AREAL_CORE_CONFIG_HOME, registry);
  assert.equal(env.AREAL_CORE_CONFIG, configPath);
});

test("verify-env uses Host V2 native desktop parent without retired desktop-source export", async () => {
  const source = await readFile(new URL("./verify-env.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /@areal\/client\/desktop-source/);
  assert.doesNotMatch(source, /\bGuiSourceSession\b/);
  assert.doesNotMatch(source, /desktop\.core\.subscribe/);
  assert.doesNotMatch(source, /packages\/workbench\/assets\/desktop-profile\.json/);
  assert.match(source, /new HostClient\(\{\s*nativeDesktop:\s*true\s*\}\)/);
  assert.match(source, /host\.shellSettings\.read/);
  assert.match(source, /host\.sessionEnv\.replace/);
});

test("verification waits for the authenticated binding even with stale V1 metadata", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "verify-env-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const host = join(home, "host");
  await mkdir(host);
  const stale = { hostId: "host", generation: "old", pid: 21 };
  await writeFile(join(host, "host.json"), JSON.stringify(stale));
  assert.equal(await readHostIdentity(home), null);
  const binding = join(host, "auth-binding.json");
  await writeFile(binding, JSON.stringify({ identity: { hostId: "host" } }));
  assert.equal(await readHostIdentity(home), null);
  const identity = { ...stale, generation: "current", pid: 42 };
  await writeFile(binding, JSON.stringify({ identity }));
  assert.deepEqual(await readHostIdentity(home), identity);
});

test("verify-env --help exits 0 and documents all subcommands", async () => {
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(process.execPath, [resolve(import.meta.dirname, "verify-env.mjs"), "--help"], {
    encoding: "utf8",
  });
  for (const subcmd of ["launch", "doctor", "approve-web", "cli", "core-thread", "model-log", "cleanup"]) {
    assert.match(out, new RegExp(`\\b${subcmd}\\b`));
  }
  assert.match(out, /scripts\/verify\/verify-env\.mjs/);
});
