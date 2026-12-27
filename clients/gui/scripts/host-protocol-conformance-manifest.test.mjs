import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as M from "./host-protocol-conformance-manifest.mts";

const url = new URL("../../../schemas/areal-host-protocol-v1.json", import.meta.url);
const schema = JSON.parse(readFileSync(url, "utf8"));
const clone = () => structuredClone(schema);
const run = (head, exec, manifest) => M.verifyDiffMappedConformance(schema, head, exec, manifest);
const th = (fn, re) => assert.throws(fn, re);
const all = new Map();
for (const e of M.CONFORMANCE_MANIFEST)
  for (const [t, l] of Object.entries(e.methods))
    M.creditMethod(all, e.scenario, `${t}:${l.join(" ")}`);

test("manifest validates and enforces direct, transitive, removal, denial-only diffs", () => {
  const ok = M.validateManifest(schema);
  assert.ok(ok.ok && ok.byM.size > 0, ok.errors.join("\n"));
  const bad = M.validateManifest(schema, M.parseManifest("b | query | local:nope.op | e |  | s"));
  const msg = bad.errors.join();
  assert.ok(msg.includes("stale local:nope.op") && msg.includes("missing checks.identity"));
  const d = clone();
  d["x-current"].local.methods["side.create"].description = "mod";
  d["x-current"].remote.methods["unmapped.future"] = d["x-current"].remote.methods["host.describe"];
  const r1 = run(d);
  assert.ok(r1.unmapped.some((u) => u.startsWith("local:side.create")));
  assert.ok(r1.unmapped.some((u) => u.startsWith("remote:unmapped.future")));
  assert.match(r1.message, /unmapped changed method/);
  const tr = clone();
  tr.$defs.NativeSideCloseParams.description = "transitive";
  assert.deepEqual(run(tr).changedDefs, ["NativeSideCloseParams"]);
  assert.ok(run(tr).unmapped[0]?.includes("$defs/NativeSideCloseParams"));
  const rem = clone();
  delete rem["x-current"].local.methods["side.create"];
  const r2 = run(rem);
  assert.ok(r2.removedMethods.has("local:side.create"));
  assert.ok(!r2.changedMethods.has("loopback:side.create"));
  const retE = M.parseManifest("ret | retirement | local:side.create | e | r | s");
  const ret = [...M.CONFORMANCE_MANIFEST, ...retE];
  assert.ok(run(rem, new Map(), ret).notExecuted[0]?.startsWith("local:side.create"));
  const cred = new Map();
  M.creditMethod(cred, "ret", "local:side.create");
  assert.equal(run(rem, cred, ret).ok, true);
  const rc = clone();
  rc["x-current"].remote.methods["manage.command"].result = "#/$defs/LocalHelloResult";
  assert.ok(run(rc, all).unmapped[0]?.includes("denial-only"));
});

test("per-method credit, base loading fail-closed, and wrong-result negative controls", () => {
  const head = clone();
  head["x-current"].local.methods["terminals.settle"].description = "changed";
  const part = new Map();
  M.creditMethod(part, "window-bound-loopback-hello-and-settle", "local:web.ticket");
  assert.ok(run(head, part).notExecuted[0]?.startsWith("local:terminals.settle"));
  M.creditMethod(part, "window-bound-loopback-hello-and-settle", "local:terminals.settle");
  assert.equal(run(head, part).ok, true);
  const re = /Unavailable conformance base schema/;
  const live = (k, v) => M.assertLiveConformance(schema, all, { [k]: v });
  const dir = mkdtempSync(join(tmpdir(), "ac-"));
  try {
    const [badF, okF] = [join(dir, "bad.json"), join(dir, "ok.json")];
    writeFileSync(badF, "{bad");
    writeFileSync(okF, JSON.stringify(schema));
    th(() => live("AREAL_CONFORMANCE_BASE", "x"), re);
    th(() => live("AREAL_DESIGN_BASE", "y"), re);
    th(() => live("GIT_DIR", dir), re);
    th(() => live("AREAL_CONFORMANCE_BASE_SCHEMA", badF), re);
    assert.equal(live("AREAL_CONFORMANCE_BASE_SCHEMA", okF).changedMethods.size, 0);
    assert.equal(live("AREAL_DESIGN_BASE", "HEAD").changedMethods.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const okH = { threadId: "t1", turns: [{ id: "u1" }] };
  M.assertRemoteHistory({ result: okH }, "t1", "u1");
  th(() => M.assertRemoteHistory({ result: { ...okH, threadId: "x" } }, "t1", "u1"));
  th(() => M.assertRemoteHistory({ result: { ...okH, turns: [] } }, "t1", "u1"));
  const okR = { commandId: "c1", admissionState: "accepted", submissionUnknown: false };
  const okRN = { ...okR, nativeRequestId: "n1" };
  M.assertRemoteCommandReceipt({ result: okRN }, "c1", "n1");
  for (const b of [{ ...okRN, commandId: "x" }, okR, { ...okRN, nativeRequestId: "n2" }])
    th(() => M.assertRemoteCommandReceipt({ result: b }, "c1", "n1"));
  M.assertSurfaceRevoked({ revoked: true }, { error: { code: "FORBIDDEN" } });
  th(() => M.assertSurfaceRevoked({ revoked: false }, { error: { code: "FORBIDDEN" } }));
  th(() => M.assertSurfaceRevoked({ revoked: true }, { result: {} }));
});
