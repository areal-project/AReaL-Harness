import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { checkBuildIdentity } from "./verify-env.mjs";

const staleCore = "Core/Runtime build inputs differ from checkout; rebuild and deploy";
const staleGui = "Renderer build inputs differ from checkout; run make gui-build";
const root = resolve(import.meta.dirname, "../../../..");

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
