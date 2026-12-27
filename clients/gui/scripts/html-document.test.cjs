"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, writeFile, realpath, symlink, truncate, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

async function fixture(t) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "areal-document-")));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, "workspace");
  await mkdir(root);
  return { scratch, root };
}
test("Host snapshot bytes, private headers, scope and CSP are enforced", async (t) => {
  const worker = require("node:module").createRequire(
    require.resolve("../../../packages/browser-automation/package.json"),
  );
  const compiled = worker("esbuild").buildSync({
    entryPoints: [worker.resolve("./src/features/transfer.ts")],
    platform: "node",
    bundle: true,
    write: false,
    format: "cjs",
  }).outputFiles[0].text;
  const candidate = { exports: {} };
  new Function("module", "exports", "require", compiled)(candidate, candidate.exports, worker);
  const { prepareDocument } = candidate.exports;
  const f = await fixture(t);
  const target = { projectId: "project", threadId: "thread" };
  const path = join(f.root, "index.html");
  const input = { ...target, path, workspacePath: f.root, valid: () => true };
  const prepare = (scope = "workspaceDirectory", owner = target) =>
    prepareDocument(input, owner, scope);
  await writeFile(path, "<b>approved</b>");

  const doc = await prepare();
  const exact = await prepare("exactHtml");
  const read = (name, grant = doc) =>
    grant.resource(grant.entry.slice(0, grant.entry.lastIndexOf("/") + 1) + name, grant.header);
  await writeFile(path, "changed");
  const result = await read("index.html");
  assert.equal(result.body.toString(), "<b>approved</b>");
  assert.equal(result.headers["Content-Type"].split(";")[0], "text/html");
  assert.equal(result.headers["Content-Length"], "15");
  assert.equal(result.headers["Cache-Control"], "no-store");
  assert.equal(result.headers["X-Content-Type-Options"], "nosniff");
  assert.equal(result.headers["Referrer-Policy"], "no-referrer");
  assert.equal(result.headers["Cross-Origin-Resource-Policy"], "same-origin");
  for (const directive of [
    "default-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
    "connect-src 'self'",
  ])
    assert.ok(result.headers["Content-Security-Policy"].split("; ").includes(directive));
  assert.notEqual(doc.origin, exact.origin);
  await assert.rejects(doc.resource(doc.entry, exact.header));
  await assert.rejects(doc.resource(exact.entry, doc.header));
  await assert.rejects(prepare("workspaceDirectory", { ...target, threadId: "other" }));
  await assert.rejects(prepare("workspaceDirectory", { ...target, projectId: "other" }));
  await assert.rejects(prepareDocument({ ...input, path: "file://" + path }, target, "exactHtml"));
  await writeFile(join(f.root, "app.js"), "ok");
  assert.equal((await read("app.js")).body.toString(), "ok");
  await assert.rejects(read("app.js", exact));
  await writeFile(join(f.scratch, "outside.js"), "secret");
  await symlink(join(f.scratch, "outside.js"), join(f.root, "link.js"));
  for (const name of [
    "../outside.js",
    "%2e%2e/outside.js",
    "link.js",
    "%2fapp.js",
    ".hidden.js",
    "other.html",
    "data.json",
  ])
    await assert.rejects(read(name));
  await truncate(path, 20 * 1024 * 1024);
  assert.equal((await read("index.html", await prepare())).body.length, 20 * 1024 * 1024);
  await truncate(path, 20 * 1024 * 1024 + 1);
  await assert.rejects(prepare());
  doc.revoke();
  await assert.rejects(read("index.html"));
});
