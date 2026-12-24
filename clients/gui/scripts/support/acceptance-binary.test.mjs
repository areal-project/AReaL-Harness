import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { copyFile, chmod, mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveAcceptanceBinary, resolveBrowserWorker } from "./acceptance-binary.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "acceptance-binary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "target/debug"), { recursive: true });
  await mkdir(join(root, ".local/dev-bin"), { recursive: true });
  await mkdir(join(root, "clients/gui"), { recursive: true });
  await writeFile(join(root, "clients/gui/package.json"), JSON.stringify({ version: "0.1.20" }));
  for (const [path, version] of [
    ["target/debug/areal", "0.1.20"],
    [".local/dev-bin/areal", "0.1.8"],
  ])
    await writeFile(join(root, path), `#!/bin/sh\necho 'areal ${version}'\n`, { mode: 0o755 });
  return root;
}

test("default selects the current source build in its service-discovery location", async (t) => {
  const root = await fixture(t);
  const binary = await resolveAcceptanceBinary(root);
  assert.equal(binary, await realpath(join(root, "target/debug/areal")));
});

test("an explicitly selected old build fails before starting a Host", async (t) => {
  const root = await fixture(t);
  await assert.rejects(
    resolveAcceptanceBinary(root, join(root, ".local/dev-bin/areal")),
    /0\.1\.8.*0\.1\.20.*make build/,
  );
});

test("browser smoke reuses the worker beside the selected Core without Cargo", async (t) => {
  const root = await fixture(t);
  const core = join(root, ".local/dev-bin/areal");
  const worker = join(root, ".local/dev-bin/areal-browser-worker");
  await copyFile(process.execPath, worker);
  assert.equal(await resolveBrowserWorker(root, core, assert.fail), worker);
  await chmod(worker, 0o600);
  await assert.rejects(resolveBrowserWorker(root, core, assert.fail), { code: "EACCES" });
});

test("missing browser worker builds the locked local binary and checks the output", async (t) => {
  const root = await fixture(t);
  const worker = join(root, "target/debug/areal-browser-worker");
  const core = join(root, ".local/dev-bin/areal");
  const build = (command, args, options) => {
    assert.equal(command, "cargo");
    assert.deepEqual(args, [
      "build",
      "--locked",
      "-p",
      "areal-runtime-exec-native",
      "--bin",
      "areal-browser-worker",
    ]);
    assert.equal(options.cwd, root);
    copyFileSync(process.execPath, worker);
  };
  await assert.rejects(
    resolveBrowserWorker(root, core, () => {}),
    { code: "ENOENT" },
  );
  assert.equal(await resolveBrowserWorker(root, core, build), worker);
});

test("portable suites reject workspace fallback even with warm Cargo outputs", async (t) => {
  const { fileURLToPath } = await import("node:url");
  const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
  const previous = process.env.AREAL_CORE_BIN;
  process.env.AREAL_CORE_BIN = "/nonexistent/areal-forbidden-in-portable-suite";
  t.after(() => {
    if (previous === undefined) delete process.env.AREAL_CORE_BIN;
    else process.env.AREAL_CORE_BIN = previous;
  });
  for (const bin of [undefined, join(workspace, "target/release/areal")])
    await assert.rejects(resolveAcceptanceBinary(workspace, bin), /Portable suites cannot resolve/);
});
