import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as M from "./host-protocol-conformance-manifest.mts";

const url = new URL("../../../schemas/areal-host-protocol-v1.json", import.meta.url);
const schema = JSON.parse(readFileSync(url, "utf8"));
const [clone, th] = [() => structuredClone(schema), (fn, re) => assert.throws(fn, re)];
const [run, c] = [(h, e, m) => M.verifyDiffMappedConformance(schema, h, e, m), M.creditMethod];
const all = new Map();
for (const e of M.CONFORMANCE_MANIFEST)
  for (const [t, l] of Object.entries(e.methods)) c(all, e.scenario, `${t}:${l.join(" ")}`);

test("manifest validates and enforces direct, transitive, removal, denial-only diffs", () => {
  const ok = M.validateManifest(schema);
  assert.ok(ok.ok && ok.byM.size > 0, ok.errors.join("\n"));
  const bad = M.validateManifest(schema, M.parseManifest("b | query | local:nope.op | e |  | s"));
  const msg = bad.errors.join();
  assert.ok(msg.includes("stale local:nope.op") && msg.includes("missing checks.identity"));
  const side = clone();
  side.$defs.LoopbackSideCreateResult.description = "watch result";
  assert.deepEqual(run(side, new Map()).notExecuted, ["loopback:side.create [side-create-watch]"]);
  assert.ok(run(side, all).ok);
  const [d, tr, rem, rc] = [clone(), clone(), clone(), clone()];
  d["x-current"].local.methods["side.close"].description = "mod";
  d["x-current"].remote.methods["unmapped.future"] = d["x-current"].remote.methods["host.describe"];
  const r1 = run(d);
  assert.ok(r1.unmapped.some((u) => u.startsWith("local:side.close")));
  assert.ok(r1.unmapped.some((u) => u.startsWith("remote:unmapped.future")));
  assert.match(r1.message, /unmapped changed method/);
  tr.$defs.NativeSideCloseParams.description = "transitive";
  assert.deepEqual(run(tr).changedDefs, ["NativeSideCloseParams"]);
  assert.ok(run(tr).unmapped[0]?.includes("$defs/NativeSideCloseParams"));
  delete rem["x-current"].local.methods["side.close"];
  const { removedMethods: rm, changedMethods: cm } = run(rem);
  assert.ok(rm.has("local:side.close") && !cm.has("loopback:side.close"));
  const retE = M.parseManifest("ret | retirement | local:side.close | e | r | s");
  const ret = [...M.CONFORMANCE_MANIFEST, ...retE];
  assert.ok(run(rem, new Map(), ret).notExecuted[0]?.startsWith("local:side.close"));
  assert.equal(run(rem, c(new Map(), "ret", "local:side.close"), ret).ok, true);
  rc["x-current"].remote.methods["manage.command"].result = "#/$defs/LocalHelloResult";
  assert.ok(run(rc, all).unmapped[0]?.includes("denial-only"));
});

test("Rust-only control changes require each operation probe even with method credit", () => {
  const scenario = "session-control-and-readback";
  const paths = ["core/host/src/gateway/controls.rs"];
  const executed = c(
    new Map(),
    scenario,
    "remote:session.control session.control#queuePause session.control#queueResume session.control#denied",
  );
  const verify = () => M.verifyDiffMappedConformance(schema, schema, executed, undefined, paths);
  const missing = verify();
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.notExecuted, [`remote:session.control#queueRemove [${scenario}]`]);
  c(executed, scenario, "remote:session.control#queueRemove");
  const covered = verify();
  assert.ok(covered.ok, covered.message);
  assert.deepEqual(covered.changedMethods.get("remote:session.control"), ["gateway/controls.rs"]);
});

test("per-method credit, base loading fail-closed, and wrong-result negative controls", () => {
  const [head, ws] = [clone(), "window-bound-loopback-hello-and-settle"];
  head["x-current"].local.methods["terminals.settle"].description = "changed";
  const part = c(new Map(), ws, "local:web.ticket");
  assert.ok(run(head, part).notExecuted[0]?.startsWith("local:terminals.settle"));
  assert.equal(run(head, c(part, ws, "local:terminals.settle")).ok, true);
  const [re, dir] = [/Unavailable conformance base schema/, mkdtempSync(join(tmpdir(), "ac-"))];
  const live = (k, v) => M.assertLiveConformance(schema, all, { [k]: v });
  try {
    const [badF, okF] = [join(dir, "bad.json"), join(dir, "ok.json")];
    writeFileSync(badF, "{bad");
    writeFileSync(okF, JSON.stringify(schema));
    const bad = { AREAL_CONFORMANCE_BASE: "x", AREAL_DESIGN_BASE: "y", GIT_DIR: dir };
    for (const [k, v] of Object.entries(bad)) th(() => live(k, v), re);
    th(() => live("AREAL_CONFORMANCE_BASE_SCHEMA", badF), re);
    const isolated = { AREAL_CONFORMANCE_BASE_SCHEMA: okF, GIT_DIR: dir };
    assert.equal(M.assertLiveConformance(schema, all, isolated).changedMethods.size, 0);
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
  const okId = "11111111-1111-4111-8111-111111111111";
  const badId = "22222222-2222-4222-8222-222222222222";
  const nmrKeys = Object.keys(schema.$defs.NativeMutationReceipt.properties).sort();
  const sc = "project-skills-write-and-selection";
  for (const m of ["worktree.project.add", "resources.command"]) {
    const receipt = m === "resources.command" ? { revision: 1 } : { projectId: "p1" };
    const good = { ...okR, commandId: okId, method: m, receipt };
    const wrongId = { ...good, commandId: badId };
    assert.deepEqual(Object.keys(wrongId).sort(), nmrKeys);
    const [h, exec] = [clone(), new Map()];
    h["x-current"].local.methods[m].description = "changed";
    const apply = (r) => [M.assertNativeMutationReceipt(r, okId, m), c(exec, sc, `local:${m}`)][0];
    const bads = [wrongId, { ...good, method: "x" }, { ...good, submissionUnknown: true }];
    for (const b of [...bads, { ...good, admissionState: "rejected" }]) th(() => apply(b));
    assert.ok(run(h, exec).notExecuted[0]?.startsWith(`local:${m}`));
    assert.deepEqual(apply(good), receipt);
    assert.equal(run(h, exec).ok, true);
  }
  M.assertSurfaceRevoked({ revoked: true }, { error: { code: "FORBIDDEN" } });
  th(() => M.assertSurfaceRevoked({ revoked: false }, { error: { code: "FORBIDDEN" } }));
  th(() => M.assertSurfaceRevoked({ revoked: true }, { result: {} }));
});
